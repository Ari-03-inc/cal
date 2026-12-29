import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { History, type SerializedEntry, storeSource } from "@cal/app-core";
import type { ExternalEvent } from "@cal/calendar-source";
import { FIXTURE_NOW, FixtureCalendar } from "@cal/fixtures";
import { createMcpServer, PROPOSAL_TTL_MS, type StoredProposal } from "@cal/mcp-server";
import { LocalStore, SessionError, type SqlDatabase } from "@cal/sync";
import type { IpcMainInvokeEvent } from "electron";
import { buildMcpb } from "../scripts/build-mcpb";
import { openDatabase } from "../src/main/db";
import { claudeCodeCommand, createLocalMcp, type LocalMcp, type McpCalls } from "../src/main/mcp";
import { type AccountWatch, watchAccount } from "../src/main/mcp/account";
import { createLocalBackend, type LocalBackendOptions } from "../src/main/mcp/backend";
import { type BusySlot, type BusySlots, createBusySlots } from "../src/main/mcp/busySlots";
import { createFixtureMcp } from "../src/main/mcp/fixture";
import { type OAuthGrants, oauthGrants } from "../src/main/mcp/grants";
import { registerMcpIpc } from "../src/main/mcp/ipc";
import { grantedScopes } from "../src/main/mcp/prefs";
import type { RemoteProposals } from "../src/main/mcp/remote";
import { createMcpSocket } from "../src/main/mcp/socket";
import { createProposalStore, type McpProposalStore } from "../src/main/mcp/store";
import { createHistoryTurns } from "../src/main/mcp/turns";
import { createMeetingStore, type MeetingStore } from "../src/main/meetings/store";
import { lineReader } from "../src/mcp/wire";
import { serveHistoryTurns } from "../src/renderer/src/lib/source";
import { channels, type DeskPrefs } from "../src/shared/api";
import { MCP_PREFS_OFF, type McpPrefs, type McpReply } from "../src/shared/mcp";

/*
 * Local MCP as an assistant meets it: a real socket, and the real stdio adapter run by Node.
 * The clock is the fixtures': Wednesday 2026-10-28, 10:40 in Los Angeles.
 */

const out = mkdtempSync(join(tmpdir(), "mcpb-"));
const { adapter, bundle } = await buildMcpb(out);
process.on("exit", () => rmSync(out, { recursive: true, force: true }));

type Json = Record<string, unknown>;
const ZONE = "America/Los_Angeles";
const DESK: DeskPrefs = {
  hiddenCalendars: [],
  calendarSets: [],
  calendarSet: "all",
  showDeclined: false,
  freeCalendars: [],
  defaultCalendar: null,
  hour12: true,
  menuBar: true,
  callNotices: true,
  morningSummary: null,
};

let root: string;
let dir: string;
let db: SqlDatabase;
let store: LocalStore;
let proposals: McpProposalStore;
let meetings: MeetingStore;
let calendar: FixtureCalendar;
let desk: DeskPrefs | undefined;
let clock: number;
let entries: SerializedEntry[];
let accounts: AccountWatch;
let commitInTurn: LocalBackendOptions["commitInTurn"];
let errors: unknown[];
let mcp: LocalMcp;
let openedFiles: string[];
let openResult: string;
let children: ChildProcess[];
let sockets: Socket[];
let server: ReturnType<typeof fakeServer>;

const busyFile = () => join(root, "mcp-busy-slots.json");

// The account signed in, and the busy times Cal's server has of each.
function fakeServer() {
  let account: { user: string | undefined; generation: number } = {
    user: undefined,
    generation: 0,
  };
  const has = new Map<string, BusySlot[]>();
  const calls: string[] = [];
  const fake = {
    has,
    calls,
    online: true,
    // Awaited by each call before it reaches the server.
    gate: Promise.resolve(),
    signIn(user: string | undefined) {
      account = { user, generation: account.generation + 1 };
    },
    session: {
      account: () => account,
      async replaceBusySlots(_deviceId: string, slots: BusySlot[]) {
        const user = await reach("replace");
        has.set(user, slots);
      },
      async clearBusySlots() {
        has.delete(await reach("clear"));
      },
    },
  };
  // Bound to whoever is signed in when it is called, as in `Session`.
  async function reach(call: string) {
    const { user } = account;
    if (!user) throw new SessionError("signed_out");
    await fake.gate;
    if (!fake.online) throw new SessionError("offline");
    calls.push(`${call} ${user}`);
    return user;
  }
  return fake;
}

const make = (over: { bundle?: string } = {}) =>
  createLocalMcp({
    dir,
    isDefaultDir: true,
    prefsFile: join(root, "mcp-prefs.json"),
    convexUrl: "https://quiet-otter-1.convex.cloud",
    adapter,
    bundle: over.bundle ?? bundle,
    accounts,
    busySlots: (onChange) =>
      createBusySlots(
        {
          session: server.session,
          calendar,
          desk: () => desk,
          now: () => clock,
          file: busyFile(),
          onError: (error) => errors.push(error),
          settleMs: 0,
        },
        onChange,
      ),
    server: (prefs) => {
      const backendFor = backendWith(prefs);
      return (signal) =>
        createMcpServer({
          backend: backendFor(signal),
          version: "1.2.3",
          now: () => new Date(clock),
          onError: (error) => errors.push(error),
        });
    },
    openPath: async (path) => {
      openedFiles.push(path);
      return openResult;
    },
    onChange: () => undefined,
    onError: (error) => errors.push(error),
  });
const backendWith = (prefs: () => McpPrefs) =>
  createLocalBackend({
    store,
    accounts,
    proposals,
    calendar,
    meetings,
    prefs,
    desk: () => desk,
    now: () => clock,
    commitInTurn: (commit) => commitInTurn(commit),
    onCalendarWrite: () => undefined,
  });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mcp-"));
  dir = join(root, "mcp");
  clock = FIXTURE_NOW.getTime();
  db = openDatabase(":memory:");
  store = new LocalStore(db, { now: () => clock });
  store.insert("settings", { key: "primaryZone", value: JSON.stringify(ZONE) });
  proposals = createProposalStore(db, store, () => clock);
  meetings = createMeetingStore(openDatabase(":memory:"), () => clock);
  calendar = new FixtureCalendar();
  desk = DESK;
  accounts = watchAccount(store);
  entries = [];
  // As with no window open.
  commitInTurn = async (commit) => {
    const done = await commit();
    if (done.entry) entries.push(done.entry);
    return done;
  };
  errors = [];
  openedFiles = [];
  openResult = "";
  children = [];
  sockets = [];
  server = fakeServer();
  mcp = make();
});
afterEach(() => {
  for (const child of children) child.kill();
  for (const socket of sockets) socket.destroy();
  mcp.stop();
  rmSync(root, { recursive: true, force: true });
});

const mode = (path: string) => lstatSync(path).mode & 0o777;
const socketPath = () => join(dir, "cal-mcp.sock");
const tokenPath = () => join(dir, "mcp.token");
const token = () => readFileSync(tokenPath(), "utf8");

// Answers by id, from anything that sends lines.
function talk(send: (line: string) => void) {
  const answers = new Map<unknown, (answer: Json) => void>();
  const stray: Json[] = [];
  let nextId = 1;
  const read = lineReader(
    1 << 25,
    (line) => {
      const answer: Json = JSON.parse(line);
      const settle = answers.get(answer.id);
      if (settle) settle(answer);
      else stray.push(answer);
    },
    () => undefined,
  );
  const request = (method: string, params?: Json) => {
    const id = nextId++;
    const answer = new Promise<Json>((resolve) => answers.set(id, resolve));
    send(JSON.stringify({ jsonrpc: "2.0", id, method, ...(params && { params }) }));
    return answer;
  };
  return { read, stray, request, send };
}
const result = async (answer: Promise<Json>) => (await answer).result as Json;

// The adapter as Claude starts it.
function assistant(...nodeArgs: string[]) {
  const child = spawn("node", [...nodeArgs, adapter], {
    env: { ...process.env, CAL_MCP_DIR: dir },
    stdio: ["pipe", "pipe", "pipe"],
  });
  children.push(child);
  const talking = talk((line) => child.stdin.write(`${line}\n`));
  child.stdout.on("data", talking.read);
  const tools = async () =>
    ((await result(talking.request("tools/list"))).tools as { name: string }[]).map(
      ({ name }) => name,
    );
  // A tool's data, or its error.
  const call = async (name: string, args: Json = {}) => {
    const answer = await talking.request("tools/call", { name, arguments: args });
    if (answer.error) return { error: answer.error } as Json;
    return (answer.result as Json).structuredContent as Json;
  };
  return { ...talking, child, tools, call };
}

// A bare connection to the socket.
async function raw() {
  const socket = connect(socketPath());
  sockets.push(socket);
  const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
  socket.on("error", () => undefined);
  await new Promise((resolve) => socket.once("connect", resolve));
  const talking = talk((line) => socket.write(`${line}\n`));
  socket.on("data", talking.read);
  return { socket, closed, ...talking };
}
const auth = (value: string) => JSON.stringify({ type: "auth", token: value });

const on = (prefs: Partial<McpPrefs> = {}) => mcp.setPrefs({ enabled: true, ...prefs });
const today = { start: "2026-10-28", end: "2026-10-28" };
const titles = (schedule: Json) => (schedule.events as { title: string }[]).map((e) => e.title);
const addTask = (title: string) =>
  store.insert("tasks", { title, position: 0, when: "anytime", estimate_min: 60 });

// A backend for one request, without the socket in front of it.
function guarded() {
  const controller = new AbortController();
  const backend = backendWith(() => ({ ...MCP_PREFS_OFF, enabled: true }))(controller.signal);
  return { backend, abort: () => controller.abort() };
}

// Keeps reads of events waiting. `asked` resolves with the first.
function holdEvents() {
  const { events } = calendar;
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const asked = new Promise<void>((resolve) => {
    calendar.events = async (...args) => {
      resolve();
      await gate;
      return events.apply(calendar, args);
    };
  });
  return {
    asked,
    release: () => {
      calendar.events = events;
      release();
    },
  };
}
const proposalCount = () => db.all("SELECT count(*) AS n FROM _mcp_proposals")[0]?.n;
const gone = { error: { code: -32001 } };

describe("the socket", () => {
  test("is off by default, and there only while it is on", async () => {
    await mcp.start();
    expect(mcp.state()).toMatchObject({ prefs: MCP_PREFS_OFF, status: "stopped" });
    expect(existsSync(dir)).toBe(false);

    expect(await on()).toMatchObject({ status: "running" });
    expect(mode(dir)).toBe(0o700);
    expect(mode(socketPath())).toBe(0o600);
    expect(mode(tokenPath())).toBe(0o600);
    expect(token()).toMatch(/^[0-9a-f]{64}$/);
    const first = token();

    const { closed, send } = await raw();
    send(auth(first));
    expect(await mcp.setPrefs({ enabled: false })).toMatchObject({ status: "stopped" });
    await closed;
    expect(existsSync(socketPath())).toBe(false);
    expect(existsSync(tokenPath())).toBe(false);

    await on();
    expect(token()).not.toBe(first);
    mcp.stop();
    expect(existsSync(socketPath())).toBe(false);
    expect(existsSync(tokenPath())).toBe(false);
    // Left on, it starts with the next launch.
    mcp = make();
    await mcp.start();
    expect(mcp.state().status).toBe("running");
  });

  test("clears up what a crash left, and tightens its folder", async () => {
    mkdirSync(dir, { mode: 0o755 });
    writeFileSync(tokenPath(), "old");
    // Leave a real stale Unix socket (rename before closing so Node's close doesn't unlink it).
    const tempSock = join(dir, "stale.sock");
    const stale = createServer();
    await new Promise<void>((resolve) => stale.listen(tempSock, resolve));
    renameSync(tempSock, socketPath());
    await new Promise<void>((resolve) => stale.close(() => resolve()));
    await mcp.start();
    expect(existsSync(tokenPath())).toBe(false);
    expect(existsSync(socketPath())).toBe(false);
    writeFileSync(tokenPath(), "old", { mode: 0o644 });
    await on();
    expect(mcp.state().status).toBe("running");
    expect(mode(dir)).toBe(0o700);
    expect(mode(tokenPath())).toBe(0o600);
  });

  test("a start that fails can be tried again", async () => {
    const socket = createMcpSocket({
      dir,
      server: (signal) =>
        createMcpServer({ backend: backendWith(() => MCP_PREFS_OFF)(signal), version: "1" }),
      scopes: () => [],
    });
    // Gone before its mode is set.
    const starting = socket.start();
    rmSync(socketPath());
    expect(await starting.catch((error: unknown) => error)).toMatchObject({ code: "ENOENT" });
    expect(socket.running()).toBe(false);
    expect(existsSync(tokenPath())).toBe(false);
    await socket.start();
    expect(socket.running()).toBe(true);
    socket.stop();
  });

  test("a token that can't be written leaves no file, open or not", () => {
    // In a process of its own, as the disk is full for all of it.
    const script = join(root, "full.ts");
    const module = join(import.meta.dir, "../src/main/mcp/socket.ts");
    writeFileSync(
      script,
      `import { mock } from "bun:test";
      import * as fs from "node:fs";
      const real = { ...fs };
      const files: number[] = [];
      mock.module("node:fs", () => ({
        ...real,
        writeSync: (file: number) => {
          files.push(file);
          throw new Error("disk full");
        },
      }));
      const { createMcpSocket } = await import(${JSON.stringify(module)});
      const failed = await createMcpSocket({ dir: ${JSON.stringify(dir)} })
        .start()
        .catch((error: Error) => error.message);
      const open = files.filter((file) => {
        try {
          return real.fstatSync(file);
        } catch {
          return false;
        }
      });
      console.log(JSON.stringify({ failed, tried: files.length, open: open.length }));`,
    );
    const { stdout } = spawnSync(process.execPath, [script], { encoding: "utf8" });
    expect(JSON.parse(stdout)).toEqual({ failed: "disk full", tried: 1, open: 0 });
    expect(readdirSync(dir)).toEqual([]);
  });

  test("follows no links", async () => {
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, dir);
    expect(await on()).toMatchObject({ status: "error", error: expect.any(String) });
    expect(existsSync(join(elsewhere, "mcp.token"))).toBe(false);
    rmSync(dir);

    const victim = join(root, "victim");
    writeFileSync(victim, "precious");
    for (const name of ["mcp.token", "cal-mcp.sock"]) {
      await mcp.setPrefs({ enabled: false });
      mkdirSync(dir, { recursive: true });
      symlinkSync(victim, join(dir, name));
      expect(await on()).toMatchObject({ status: "error" });
      expect(readFileSync(victim, "utf8")).toBe("precious");
      expect(lstatSync(join(dir, name)).isSymbolicLink()).toBe(true);
      rmSync(join(dir, name));
    }
    // The adapter won't read a token through one either.
    writeFileSync(victim, "0".repeat(64));
    symlinkSync(victim, tokenPath());
    expect(await assistant().request("ping")).toMatchObject({ error: { code: -32001 } });
  });

  test("hangs up on anyone without the token", async () => {
    await on();
    const request = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const wrong = [auth("0".repeat(64)), auth(""), auth(`${token()}0`), request, "nonsense", "{}"];
    for (const first of wrong) {
      const { closed, stray, send } = await raw();
      send(`${first}\n${request}`);
      await closed;
      expect(stray).toEqual([]);
    }
  });

  test("answers after the token, in the same breath too, and survives nonsense", async () => {
    await on();
    const { request, send, stray } = await raw();
    send(auth(token()));
    expect(await result(request("ping"))).toEqual({});
    send("{oops");
    // U+2028 is a line break to some, but not in JSON.
    expect(await request("no\u2028such")).toMatchObject({ error: { code: -32601 } });
    expect(stray).toMatchObject([{ id: null, error: { code: -32700 } }]);
  });

  test("keeps to its limits", async () => {
    await on();
    const { closed, socket, send } = await raw();
    send(auth(token()));
    socket.write("x".repeat(1024 * 1024 + 1));
    await closed;

    const held = await Promise.all(Array.from({ length: 16 }, raw));
    for (const { send } of held) send(auth(token()));
    await Promise.all(held.map(({ request }) => request("ping")));
    await (await raw()).closed;
    held[0]?.socket.destroy();
    await held[0]?.closed;
    await Bun.sleep(20);
    const next = await raw();
    next.send(auth(token()));
    expect(await result(next.request("ping"))).toEqual({});
  });
});

describe("the adapter", () => {
  test("says so while Cal is off, and connects once it is on", async () => {
    const { request, child } = assistant();
    const refused = {
      error: { code: -32001, message: expect.stringContaining("Cal is not running or Local MCP") },
    };
    expect(await request("initialize")).toMatchObject(refused);
    await on();
    expect(await result(request("initialize"))).toMatchObject({
      serverInfo: { name: "cal", version: "1.2.3" },
    });
    // Cal quits, and starts again with another token.
    mcp.stop();
    await Bun.sleep(50);
    expect(await request("ping")).toMatchObject(refused);
    mcp = make();
    await mcp.start();
    expect(await result(request("ping"))).toEqual({});
    expect(child.exitCode).toBeNull();
  });

  test("a message that meets a socket on its way out goes to the next one", async () => {
    // Sockets tell of their close only once signalled, so that messages come in between.
    const slow = join(root, "slow.cjs");
    writeFileSync(
      slow,
      `const { Socket } = require("node:net");
      const { emit } = Socket.prototype;
      let held = [];
      Socket.prototype.emit = function (name, ...args) {
        if (name !== "close" || !held) return emit.call(this, name, ...args);
        held.push(() => emit.call(this, name, ...args));
        return true;
      };
      process.on("SIGUSR2", () => {
        const late = held;
        held = undefined;
        for (const close of late) close();
        console.error("closed late: " + late.length);
      });`,
    );
    await on();
    const { request, call, child } = assistant("--require", slow);
    expect(await result(request("ping"))).toEqual({});
    // One under way when Cal goes is told so, though its socket was replaced.
    const { access } = calendar;
    const asked = new Promise<void>((resolve) => {
      calendar.access = () => {
        resolve();
        return new Promise(() => undefined);
      };
    });
    const stuck = call("get_schedule", today);
    await asked;
    calendar.access = access;
    mcp.stop();
    mcp = make();
    await mcp.start();
    await Bun.sleep(100);
    expect(await result(request("ping"))).toEqual({});
    expect(await stuck).toMatchObject({
      error: { code: -32001, message: expect.stringContaining("before it answered") },
    });
    // The old socket's close, when it comes, leaves the new one be.
    const closed = new Promise<string>((resolve) => {
      child.stderr.on("data", (data) => {
        const [, count] = /closed late: (\d+)/.exec(String(data)) ?? [];
        if (count) resolve(count);
      });
    });
    child.kill("SIGUSR2");
    expect(await closed).toBe("1");
    expect(await result(request("ping"))).toEqual({});
  });

  test("answers what is still open when the assistant hangs up, then leaves", async () => {
    await on();
    const { request, child } = assistant();
    const exit = new Promise((resolve) => child.once("exit", resolve));
    const answer = request("tools/list");
    child.stdin?.end();
    expect(await answer).toHaveProperty("result");
    expect(await exit).toBe(0);
  });

  test("needs nothing but Node, and writes only JSON-RPC to stdout", async () => {
    const source = readFileSync(adapter, "utf8");
    const imports = [...source.matchAll(/(?:from|import|require)\s*\(?\s*"([^"]+)"/g)];
    expect(imports.length).toBeGreaterThan(0);
    for (const [, name] of imports) expect(name).toStartWith("node:");
    const { stdout, stderr, status } = spawnSync("node", [adapter], {
      env: { ...process.env, CAL_MCP_DIR: dir },
      input: 'nonsense\n{"jsonrpc":"2.0","method":"notifications/initialized"}\n',
      encoding: "utf8",
    });
    expect(status).toBe(0);
    expect(stderr).toContain("cal-mcp:");
    expect(
      stdout
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
    ).toMatchObject([{ id: null, error: { code: -32700 } }]);
  });
});

describe("planning", () => {
  test("goes from a look at the day to an applied plan that Undo takes back", async () => {
    const task = addTask("Write the report");
    await on();
    const { request, tools, call } = assistant();
    await request("initialize");
    expect(await tools()).toEqual([
      "get_schedule",
      "list_tasks",
      "list_habits",
      "list_projects_and_areas",
      "propose_schedule",
      "propose_changes",
      "commit_proposal",
      "upsert_task",
      "complete_task",
      "log_habit",
      "pause_habit",
    ]);

    const schedule = await call("get_schedule", today);
    expect(schedule.coverage).toEqual({ level: "full" });
    expect(titles(schedule)).toContain("All Hands");

    const proposal = await call("propose_schedule", { taskUuids: [task] });
    expect(proposal).toMatchObject({ status: "pending", requiresLocalFinalization: false });
    expect(store.list("time_blocks")).toEqual([]);
    const commit = { proposalId: proposal.proposalId, idempotencyKey: "once" };
    expect(await call("commit_proposal", commit)).toMatchObject({ status: "applied" });
    expect(store.list("time_blocks").map((block) => block.task_uuid)).toEqual([task]);
    // A retry changes nothing more.
    expect(await call("commit_proposal", commit)).toMatchObject({ status: "applied" });
    expect(await call("commit_proposal", { proposalId: proposal.proposalId })).toMatchObject({
      error: { code: "PROPOSAL_ALREADY_APPLIED" },
    });
    expect(entries).toHaveLength(1);

    // As the main window does with it.
    const history = new History(storeSource(store));
    for (const entry of entries) history.record(entry);
    await history.settled();
    expect(history.nextUndo).toBe(entries[0]?.label);
    await history.undo();
    expect(store.list("time_blocks")).toEqual([]);
    expect(store.get("tasks", task)?.title).toBe("Write the report");
    await history.redo();
    expect(store.list("time_blocks")).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  test("a proposal whose records changed writes nothing, and one keeps its key", async () => {
    const task = addTask("Draft");
    await on();
    const { call } = assistant();
    const intents = [
      { kind: "create_task", title: "Extra" },
      { kind: "update_task", taskUuid: task, title: "Final" },
    ];
    const first = await call("propose_changes", { intents, idempotencyKey: "k" });
    const again = await call("propose_changes", { intents, idempotencyKey: "k" });
    expect(again.proposalId).toBe(first.proposalId);
    clock += 1000;
    store.update("tasks", task, { title: "Mine" });
    const stale = { error: { code: "PROPOSAL_STALE" } };
    expect(await call("commit_proposal", { proposalId: first.proposalId })).toMatchObject(stale);
    expect(await call("commit_proposal", { proposalId: first.proposalId })).toMatchObject(stale);
    expect(store.list("tasks").map(({ title }) => title)).toEqual(["Mine"]);
    expect(entries).toEqual([]);

    const fresh = await call("propose_changes", { intents, idempotencyKey: "k" });
    expect(fresh.proposalId).not.toBe(first.proposalId);
    clock += PROPOSAL_TTL_MS;
    expect(await call("commit_proposal", { proposalId: fresh.proposalId })).toMatchObject({
      error: { code: "PROPOSAL_EXPIRED" },
    });
    // Long gone, it is forgotten altogether.
    clock += 2 * 3_600_000;
    expect(proposals.get(String(fresh.proposalId))).toBeUndefined();
    expect(db.all("SELECT count(*) AS n FROM _mcp_proposals")).toEqual([{ n: 0 }]);
  });

  test("a proposal belongs to one account, and is never sent to be synced", async () => {
    await on();
    const { call } = assistant();
    const intents = [{ kind: "create_task", title: "Private" }];
    const { proposalId } = await call("propose_changes", { intents });
    const waiting = store.pendingCount();
    store.setUser("someone");
    expect(store.pendingCount()).toBe(waiting);
    // It was hung up on, and connects again.
    await Bun.sleep(100);
    expect(await call("commit_proposal", { proposalId })).toMatchObject({
      error: { code: "PROPOSAL_NOT_FOUND" },
    });
  });

  test("can never write a synced meeting summary, or read one from the records", async () => {
    await on();
    const { call } = assistant();
    const intents = [{ kind: "create_task", title: "Fine" }];
    const { proposalId } = await call("propose_changes", { intents });
    const stored = proposals.get(String(proposalId));
    if (!stored) throw new Error("It wasn't stored");
    const [change] = stored.proposal.changes;
    if (change?.kind !== "insert") throw new Error("It adds nothing");
    // What a compiler gone wrong could make.
    const forged = {
      ...stored,
      proposal: {
        ...stored.proposal,
        id: "prop_forged",
        changes: [change, { ...change, table: "meeting_notes", uuid: "n" }],
      },
    } as unknown as StoredProposal;
    expect(() => proposals.save(forged)).toThrow("Synced summaries");
    db.run(
      `INSERT INTO _mcp_proposals (id, account, idempotency_key, delete_at, json)
        VALUES ('prop_forged', '', NULL, ?, ?)`,
      [clock + 1e9, JSON.stringify(forged)],
    );
    expect(await call("commit_proposal", { proposalId: "prop_forged" })).toMatchObject({
      error: { code: -32603 },
    });
    expect(store.list("tasks")).toEqual([]);
    expect(store.list("meeting_notes")).toEqual([]);
    expect(entries).toEqual([]);
    const snapshot = await guarded().backend.snapshot();
    expect(Object.keys(snapshot)).not.toContain("meeting_notes");
  });
});

describe("calendars", () => {
  test("hidden ones never appear or take up time, by hand or by set", async () => {
    const task = addTask("Deep work");
    await on();
    const { call } = assistant();
    const busyAt = async () => {
      const { freeBusy } = await call("get_schedule", today);
      return JSON.stringify((freeBusy as Json).busy);
    };
    expect(await busyAt()).toContain("T16:00:00-07:00");
    desk = { ...DESK, hiddenCalendars: ["work"] };
    const hidden = await call("get_schedule", today);
    expect(titles(hidden)).toEqual(["Gym"]);
    expect(JSON.stringify(hidden)).not.toContain("Work");
    // All that shows was seen, so plans can be made and applied.
    expect(hidden.coverage).toEqual({ level: "full" });
    expect(await busyAt()).not.toContain("T16:00:00-07:00");
    // All Hands is from four to five.
    const four = "2026-10-28T16:00:00-07:00";
    const planned = async () => {
      const plan = { taskUuids: [task], horizonDays: 1, earliestStart: four };
      const { diff } = await call("propose_schedule", plan);
      return (diff as { start: string }[])[0]?.start;
    };
    expect(await planned()).toBe(four);
    desk = DESK;
    expect(await planned()).toBe("2026-10-28T17:00:00-07:00");

    desk = {
      ...DESK,
      calendarSet: "s",
      calendarSets: [{ id: "s", name: "Home", calendars: ["personal"] }],
    };
    expect(titles(await call("get_schedule", today))).toEqual(["Gym"]);
  });

  test("coverage says what couldn't be seen", async () => {
    await on();
    const { call } = assistant();
    const coverage = async () => (await call("get_schedule", today)).coverage;
    const { events } = calendar;
    calendar.events = async (start, end, ids) => {
      if (ids?.includes("personal")) throw new Error("no calendar");
      return events.call(calendar, start, end, ids);
    };
    expect(await coverage()).toEqual({ level: "partial", missing: ["Personal"] });
    calendar.access = async () => "denied";
    const denied = await call("get_schedule", today);
    expect(denied).toMatchObject({ coverage: { level: "cal_only" }, events: [] });
    // Before the window has said which are hidden, none are shown.
    calendar = new FixtureCalendar();
    desk = undefined;
    expect(await coverage()).toMatchObject({ level: "cal_only" });
  });

  test("events can be written only once that is allowed", async () => {
    await on();
    const { call, tools } = assistant();
    const create = {
      action: "create",
      title: "Coffee",
      start: "2026-10-28T14:00:00-07:00",
      end: "2026-10-28T14:30:00-07:00",
    };
    expect(await tools()).not.toContain("manage_calendar_event");
    expect(await call("manage_calendar_event", create)).toMatchObject({ error: { code: -32602 } });

    await mcp.setPrefs({ allowCalendarWrites: true });
    expect(await tools()).toContain("manage_calendar_event");
    desk = { ...DESK, hiddenCalendars: ["family"], defaultCalendar: "personal" };
    const { eventId } = await call("manage_calendar_event", create);
    const find = async (id: unknown) =>
      (await calendar.events("2026-10-01T00:00:00Z", "2026-11-30T00:00:00Z")).find(
        (event) => event.id === id,
      );
    expect(await find(eventId)).toMatchObject({ title: "Coffee", calendarId: "personal" });
    // Moved by its start alone, it stays half an hour long.
    const start = "2026-10-28T15:00:00-07:00";
    await call("manage_calendar_event", { action: "update", eventId, start });
    expect(await find(eventId)).toMatchObject({ start, end: "2026-10-28T15:30:00-07:00" });
    await call("manage_calendar_event", { action: "delete", eventId });
    expect(await find(eventId)).toBeUndefined();

    const day = { ...create, start: "2026-10-28", end: "2026-10-29" };
    const allDay = await call("manage_calendar_event", day);
    expect(await find(allDay.eventId)).toMatchObject({
      allDay: true,
      start: "2026-10-28T00:00:00-07:00",
      end: "2026-10-30T00:00:00-07:00",
    });
    // Moved over the end of daylight saving time (November 1) and back, it stays two days.
    for (const [start, from, to] of [
      ["2026-10-31", "2026-10-31T00:00:00-07:00", "2026-11-02T00:00:00-08:00"],
      ["2026-11-10", "2026-11-10T00:00:00-08:00", "2026-11-12T00:00:00-08:00"],
      ["2026-11-01", "2026-11-01T00:00:00-07:00", "2026-11-03T00:00:00-08:00"],
      ["2026-10-20", "2026-10-20T00:00:00-07:00", "2026-10-22T00:00:00-07:00"],
    ]) {
      const { eventId } = allDay;
      await call("manage_calendar_event", { action: "update", eventId, start });
      expect(await find(eventId)).toMatchObject({ allDay: true, start: from, end: to });
    }
    // macOS can end one a second before midnight.
    const { id } = await calendar.createEvent({
      calendarId: "personal",
      title: "Holiday",
      start: "2026-10-28T00:00:00-07:00",
      end: "2026-10-28T23:59:59-07:00",
      allDay: true,
    });
    await call("manage_calendar_event", { action: "update", eventId: id, start: "2026-11-01" });
    expect(await find(id)).toMatchObject({
      start: "2026-11-01T00:00:00-07:00",
      end: "2026-11-02T00:00:00-08:00",
    });
  });

  test("read-only and hidden ones are refused", async () => {
    await on({ allowCalendarWrites: true });
    desk = { ...DESK, hiddenCalendars: ["family"] };
    const { call } = assistant();
    const idOf = async (title: string) =>
      (await calendar.events("2026-10-01T00:00:00Z", "2026-11-30T00:00:00Z")).find(
        (event) => event.title === title,
      )?.id;
    const readOnly = { error: { code: "INVALID_INPUT", message: expect.stringContaining("only") } };
    const missing = { error: { code: "NOT_FOUND" } };
    const event = { action: "create", title: "X", start: "2026-10-28", end: "2026-10-28" };
    const change = (args: Json) => call("manage_calendar_event", args);
    expect(await change({ ...event, calendarId: "holidays" })).toMatchObject(readOnly);
    expect(await change({ ...event, calendarId: "family" })).toMatchObject(missing);
    const halloween = await idOf("Halloween");
    expect(await change({ action: "delete", eventId: halloween })).toMatchObject(readOnly);
    const soccer = await idOf("Soccer");
    for (const action of ["delete", "update"])
      expect(await change({ action, eventId: soccer, title: "Mine" })).toMatchObject(missing);
    const gym = await idOf("Gym");
    for (const [calendarId, refusal] of [
      ["family", missing],
      ["holidays", readOnly],
    ] as const)
      expect(await change({ action: "update", eventId: gym, calendarId })).toMatchObject(refusal);
    expect(await idOf("Halloween")).toBe(halloween);
    expect(await idOf("Soccer")).toBe(soccer);
  });
});

describe("meetings", () => {
  const SUMMARY = ["list_meeting_notes", "get_meeting_notes", "search_meetings"];
  const TRANSCRIPT = ["get_meeting_transcript", "search_transcripts"];
  let meetingId: string;
  beforeEach(() => {
    const meeting = meetings.createMeeting({
      title: "Beta sync",
      startedAt: clock,
      status: "recorded",
      targetKind: "microphone",
      personalNotes: "Ask for a raise",
    });
    meetingId = meeting.id;
    meetings.replaceSegments(meetingId, [
      { speaker: "you", startMs: 0, endMs: 900, text: "The zebra launch slips" },
      { speaker: "remote", startMs: 900, endMs: 1800, text: "Understood" },
    ]);
    meetings.saveNotes({
      meetingId,
      templateId: "t",
      markdown: "## Overview\nThe launch moves to Friday.",
      structured: undefined,
      modelLabel: undefined,
      transcriptRevision: 0,
    });
  });

  test("are off by default, and summaries and transcripts are separate choices", async () => {
    await on();
    const { call, tools } = assistant();
    const refused = { error: { code: -32602 } };
    for (const name of [...SUMMARY, ...TRANSCRIPT]) expect(await tools()).not.toContain(name);
    expect(await call("list_meeting_notes")).toMatchObject(refused);
    expect(await call("get_meeting_transcript", { meetingId })).toMatchObject(refused);

    await mcp.setPrefs({ allowMeetingSummaries: true });
    expect(await tools()).toEqual(expect.arrayContaining(SUMMARY));
    for (const name of TRANSCRIPT) expect(await tools()).not.toContain(name);
    const list = await call("list_meeting_notes");
    expect(list.meetings).toMatchObject([{ meetingId, title: "Beta sync" }]);
    const notes = await call("get_meeting_notes", { meetingId });
    expect(notes.markdown).toContain("Friday");
    expect(JSON.stringify([list, notes])).not.toContain("raise");
    const found = async (query: string) =>
      ((await call("search_meetings", { query })).matches as unknown[]).length;
    expect(await found("beta friday")).toBe(1);
    // Only said, never summed up.
    expect(await found("zebra")).toBe(0);
    expect(await call("search_transcripts", { query: "zebra" })).toMatchObject(refused);

    await mcp.setPrefs({ allowMeetingTranscripts: true });
    expect(await tools()).toEqual(expect.arrayContaining(TRANSCRIPT));
    expect(await call("get_meeting_transcript", { meetingId, limit: 1 })).toMatchObject({
      total: 2,
      segments: [{ speaker: "You", text: "The zebra launch slips" }],
      nextOffset: 1,
    });
    expect((await call("search_transcripts", { query: "zebra" })).matches).toHaveLength(1);

    // Transcripts go with summaries, and don't come back with them.
    await mcp.setPrefs({ allowMeetingSummaries: false });
    expect(mcp.state().prefs.allowMeetingTranscripts).toBe(false);
    for (const name of [...SUMMARY, ...TRANSCRIPT]) expect(await tools()).not.toContain(name);
  });

  test("scopes follow the switches", () => {
    const all: McpPrefs = {
      enabled: true,
      allowCalendarWrites: true,
      allowMeetingSummaries: true,
      allowMeetingTranscripts: true,
    };
    expect(grantedScopes(MCP_PREFS_OFF)).toEqual([]);
    expect(grantedScopes({ ...all, enabled: false })).toEqual([]);
    expect(grantedScopes(all)).toEqual(
      expect.arrayContaining(["meetings:read", "meetings:transcripts:read"]),
    );
    expect(grantedScopes({ ...all, allowMeetingTranscripts: false })).not.toContain(
      "meetings:transcripts:read",
    );
    const none = grantedScopes({ ...all, allowMeetingSummaries: false });
    expect(none).not.toContain("meetings:read");
    expect(none).not.toContain("meetings:transcripts:read");
    // Time blocks can be planned either way.
    expect(none).toContain("schedule:write");
  });
});

describe("the bundle", () => {
  const unzip = (...args: string[]) => spawnSync("unzip", args, { maxBuffer: 1 << 25 }).stdout;

  test("is a ZIP with a manifest, the adapter and Cal's icon", () => {
    expect(readFileSync(bundle).subarray(0, 4).toString("latin1")).toBe("PK\u0003\u0004");
    expect(unzip("-Z1", bundle).toString().trim().split("\n").sort()).toEqual([
      "icon.png",
      "manifest.json",
      "server/cal-mcp.mjs",
    ]);
    const manifest: Json = JSON.parse(unzip("-p", bundle, "manifest.json").toString());
    expect(manifest).toMatchObject({
      manifest_version: "0.3",
      name: "cal-local",
      display_name: "Cal (Local Mac)",
      author: { name: expect.any(String) },
      icon: "icon.png",
      server: {
        type: "node",
        entry_point: "server/cal-mcp.mjs",
        // biome-ignore lint/suspicious/noTemplateCurlyInString: Claude Desktop's, not ours.
        mcp_config: { command: "node", args: ["${__dirname}/server/cal-mcp.mjs"] },
      },
      compatibility: { platforms: ["darwin"] },
    });
    expect(unzip("-p", bundle, "server/cal-mcp.mjs").equals(readFileSync(adapter))).toBe(true);
    const icon = readFileSync(join(import.meta.dir, "../../mobile/assets/icon.png"));
    expect(unzip("-p", bundle, "icon.png").equals(icon)).toBe(true);
  });

  test("can be built to a relative path", async () => {
    const built = await buildMcpb(relative(process.cwd(), join(root, "built")));
    expect(built.bundle).toBe(join(root, "built/Cal-Local.mcpb"));
    expect(existsSync(built.adapter)).toBe(true);
    expect(existsSync(built.bundle)).toBe(true);
  });

  test("opens in Claude Desktop, or says why it can't", async () => {
    await mcp.installClaudeDesktop();
    expect(openedFiles).toEqual([bundle]);
    openResult = "No application";
    expect(mcp.installClaudeDesktop()).rejects.toMatchObject({ code: "open_failed" });
    mcp = make({ bundle: join(root, "missing.mcpb") });
    expect(mcp.installClaudeDesktop()).rejects.toMatchObject({ code: "bundle_missing" });
  });

  test("the command for Claude Code survives any path", () => {
    expect(claudeCodeCommand("/Applications/Cal.app/x.mjs")).toBe(
      "claude mcp add cal -- node '/Applications/Cal.app/x.mjs'",
    );
    const odd = `/tmp/a "b" $HOME \`id\` \\ wow! it's/x.mjs`;
    const command = claudeCodeCommand(odd, "/tmp/Bob's data!");
    for (const shell of ["sh", "bash", "zsh"]) {
      const words = spawnSync(shell, ["-c", `claude() { printf '%s\\n' "$@"; }; ${command}`]);
      if (shell !== "sh" && words.error && "code" in words.error && words.error.code === "ENOENT") {
        continue;
      }
      expect(words.error).toBeUndefined();
      expect(words.status).toBe(0);
      expect(words.stdout.toString().trim().split("\n")).toEqual([
        "mcp",
        "add",
        "cal",
        "-e",
        "CAL_MCP_DIR=/tmp/Bob's data!",
        "--",
        "node",
        odd,
      ]);
    }
  });
});

describe("windows", () => {
  const remote: RemoteProposals = {
    fetchRemoteProposal: async () => null,
    markRemoteProposalFinalized: async () => true,
    claimRemoteProposal: async () => "claimed",
    releaseRemoteProposal: async () => {},
    applyRemoteProposal: () => ({ ok: true, entry: { label: "", ops: [] } }),
  };
  const ended: string[] = [];
  const listed: string[] = [];
  const grants: OAuthGrants = {
    listOAuthGrants: async (accountId) => {
      listed.push(accountId);
      return [];
    },
    revokeOAuthGrant: async (familyId) => {
      ended.push(familyId);
      return { revoked: true };
    },
    revokeAllOAuthGrants: async (accountId) => {
      ended.push(`all of ${accountId}`);
      return { revoked: 2 };
    },
  };
  const wired = (service: McpCalls) => {
    let handler: ((event: IpcMainInvokeEvent, call: unknown) => Promise<McpReply>) | undefined;
    registerMcpIpc(
      (channel, fn) => {
        expect(channel).toBe("cal:mcp");
        handler = fn;
      },
      service,
      remote,
      grants,
    );
    return (call: unknown) => handler?.({ sender: {} } as IpcMainInvokeEvent, call);
  };

  test("change only what there is to change", async () => {
    const send = wired(mcp);
    for (const call of [
      undefined,
      "state",
      { method: "state" },
      { method: "stop", args: [] },
      { method: "constructor", args: [] },
      { method: "setPrefs", args: [] },
      { method: "setPrefs", args: [null] },
      { method: "setPrefs", args: [{ enabled: "yes" }] },
      { method: "setPrefs", args: [{ enabled: true, dir: "/tmp" }] },
      // Not a preference: it is an account's own.
      { method: "setPrefs", args: [{ shareBusySlots: true }] },
      { method: "setShareBusySlots", args: [true] },
      { method: "setShareBusySlots", args: [1, "ana"] },
      { method: "clearBusySlots", args: [] },
      { method: "clearBusySlots", args: [""] },
      { method: "listOAuthGrants", args: [] },
      { method: "listOAuthGrants", args: [{ user: "ana" }] },
      { method: "revokeOAuthGrant", args: [] },
      { method: "revokeOAuthGrant", args: [{ familyId: "f" }] },
      { method: "revokeOAuthGrant", args: ["a b"] },
      { method: "revokeOAuthGrant", args: ["x".repeat(101)] },
      { method: "revokeAllOAuthGrants", args: [] },
      { method: "revokeAllOAuthGrants", args: [""] },
      { method: "revokeAllOAuthGrants", args: [{ user: "ana" }] },
      { method: "fetchRemoteProposal", args: ["prop_a/b"] },
      { method: "markRemoteProposalFinalized", args: [{}] },
      { method: "claimRemoteProposal", args: ["prop_a"] },
      { method: "claimRemoteProposal", args: ["prop_a", { user: "u" }] },
      { method: "releaseRemoteProposal", args: ["prop_a", null] },
      { method: "applyRemoteProposal", args: [{ id: "prop_a" }, {}, { user: "u", generation: 0 }] },
    ])
      expect(await send(call)).toMatchObject({ ok: false, error: { code: "invalid_input" } });
    expect(mcp.state().prefs).toEqual(MCP_PREFS_OFF);
    expect(ended).toEqual([]);
    const id = crypto.randomUUID();
    expect(await send({ method: "revokeOAuthGrant", args: [id] })).toEqual({
      ok: true,
      value: { revoked: true },
    });
    expect(await send({ method: "revokeAllOAuthGrants", args: ["ana"] })).toEqual({
      ok: true,
      value: { revoked: 2 },
    });
    expect(ended).toEqual([id, "all of ana"]);
    expect(listed).toEqual([]);
    expect(await send({ method: "listOAuthGrants", args: ["ana"] })).toEqual({
      ok: true,
      value: [],
    });
    expect(listed).toEqual(["ana"]);
    // No one is signed in, and then someone else is.
    const refused = { ok: false, error: { code: "account_changed" } };
    for (const user of [undefined, "ben"]) {
      server.signIn(user);
      for (const call of [
        { method: "setShareBusySlots", args: [true, "ana"] },
        { method: "clearBusySlots", args: ["ana"] },
      ])
        expect(await send(call)).toMatchObject(refused);
    }
    expect(server.calls).toEqual([]);
    expect(existsSync(busyFile())).toBe(false);
    server.signIn("ana");
    expect(await send({ method: "clearBusySlots", args: ["ana"] })).toMatchObject({
      ok: true,
      value: { shareBusySlots: false, clearingBusySlots: false },
    });

    const reply = await send({ method: "setPrefs", args: [{ enabled: true }] });
    expect(reply).toMatchObject({ ok: true, value: { status: "running" } });
    // The token is between main and the adapter.
    expect(JSON.stringify(reply)).not.toContain(token());
    expect(JSON.parse(readFileSync(join(root, "mcp-prefs.json"), "utf8"))).toEqual({
      ...MCP_PREFS_OFF,
      enabled: true,
    });
  });

  test("end all assistants only of the account they show", async () => {
    let user: string | undefined = "ben";
    let revokes = 0;
    const real = oauthGrants({
      account: () => ({ user, generation: 1 }),
      listOAuthGrants: async () => [],
      revokeOAuthGrant: async () => ({ revoked: true }),
      revokeAllOAuthGrants: async () => ({ revoked: ++revokes }),
    });
    const refused = { code: "account_changed" };
    await expect(real.revokeAllOAuthGrants("ana")).rejects.toMatchObject(refused);
    user = undefined;
    await expect(real.revokeAllOAuthGrants("ana")).rejects.toMatchObject(refused);
    expect(revokes).toBe(0);
    user = "ana";
    expect(await real.revokeAllOAuthGrants("ana")).toEqual({ revoked: 1 });
  });

  test("list assistants only of the account they show", async () => {
    let account: { user: string | undefined; generation: number } = { user: "ben", generation: 1 };
    let asked = 0;
    const answer = Promise.withResolvers<[]>();
    const real = oauthGrants({
      account: () => account,
      listOAuthGrants: () => {
        asked++;
        return answer.promise;
      },
      revokeOAuthGrant: async () => ({ revoked: true }),
      revokeAllOAuthGrants: async () => ({ revoked: 0 }),
    });
    const refused = { code: "account_changed" };
    await expect(real.listOAuthGrants("ana")).rejects.toMatchObject(refused);
    account = { user: undefined, generation: 2 };
    await expect(real.listOAuthGrants("ana")).rejects.toMatchObject(refused);
    // Not even asked for.
    expect(asked).toBe(0);
    account = { user: "ana", generation: 3 };
    const during = real.listOAuthGrants("ana");
    // Out and in again while the answer was on its way.
    account = { user: "ana", generation: 4 };
    answer.resolve([]);
    await expect(during).rejects.toMatchObject(refused);
    expect(await real.listOAuthGrants("ana")).toEqual([]);
  });

  test("never hear what went wrong inside", async () => {
    const send = wired({
      ...mcp,
      setPrefs: () => Promise.reject(new Error("EACCES /Users/someone/secret")),
    });
    const reply = await send({ method: "setPrefs", args: [{}] });
    expect(reply).toMatchObject({ ok: false, error: { code: "failed" } });
    expect(JSON.stringify(reply)).not.toContain("secret");
  });

  test("damaged settings are off", async () => {
    writeFileSync(
      join(root, "mcp-prefs.json"),
      '{"enabled":"true","allowMeetingTranscripts":true}',
    );
    mcp = make();
    expect(mcp.state().prefs).toEqual(MCP_PREFS_OFF);
  });

  test("in fixture mode nothing listens and nothing is opened", async () => {
    const files: string[] = [];
    const statuses: string[] = [];
    const fixture = createFixtureMcp(
      ({ status }) => statuses.push(status),
      (file) => files.push(file),
    );
    await fixture.setPrefs({ enabled: true, allowMeetingTranscripts: true });
    expect(fixture.state().prefs.allowMeetingTranscripts).toBe(false);
    await fixture.installClaudeDesktop();
    expect([statuses, files]).toEqual([["running"], ["Cal-Local.mcpb"]]);
    expect(existsSync(dir)).toBe(false);
  });
});

describe("a request outlived by what it was for", () => {
  const add = { title: "Secret of A" };

  test("another account signing in hangs up, and nothing reaches its records", async () => {
    store.setUser("a");
    await on();
    const { call } = assistant();
    const { asked, release } = holdEvents();
    const answer = call("upsert_task", add);
    await asked;
    store.setUser("b");
    expect(await answer).toMatchObject(gone);
    release();
    await Bun.sleep(50);
    expect(store.list("tasks")).toEqual([]);
    expect(store.pendingCount()).toBe(0);
    expect(proposalCount()).toBe(0);
    // The adapter connects again, for the new account.
    expect(await call("upsert_task", { title: "B's own" })).toMatchObject({ status: "applied" });
    expect(store.list("tasks").map(({ title }) => title)).toEqual(["B's own"]);
  });

  test("one from before is refused even once its account is back, or on a first sign-in", async () => {
    const signedOut = guarded().backend;
    store.setUser("a");
    expect(signedOut.snapshot()).rejects.toThrow("Another account");

    const { call } = await (async () => {
      await on();
      return assistant();
    })();
    const { proposalId } = await call("propose_changes", {
      intents: [{ kind: "create_task", title: "Later" }],
    });
    const id = String(proposalId);
    const stored = proposals.get(id);
    if (!stored) throw new Error("It wasn't stored");
    const { backend } = guarded();
    const { asked, release } = holdEvents();
    const reading = backend.calendar({ start: clock, end: clock + 1000 });
    await asked;
    store.setUser("b");
    store.setUser("a");
    release();
    expect(reading).rejects.toThrow("Another account");
    expect(backend.getProposal(id)).rejects.toThrow("Another account");
    expect(backend.saveProposal(stored)).rejects.toThrow("Another account");
    expect(backend.commitProposal({ proposalId: id })).rejects.toThrow("Another account");
    expect(store.list("tasks")).toEqual([]);
    expect(await guarded().backend.commitProposal({ proposalId: id })).toMatchObject({
      status: "applied",
    });
  });

  for (const [how, end] of [
    ["turned off", () => mcp.setPrefs({ enabled: false })],
    [
      "turned off and on again",
      async () => {
        await mcp.setPrefs({ enabled: false });
        await on();
      },
    ],
    ["quit", async () => mcp.stop()],
  ] as const)
    test(`${how} while a request reads the calendar, it writes nothing`, async () => {
      await on({ allowCalendarWrites: true });
      const { call } = assistant();
      const [gym] = (await calendar.events("2026-10-28T00:00:00Z", "2026-10-29T12:00:00Z")).filter(
        ({ title }) => title === "Gym",
      );
      const { asked, release } = holdEvents();
      const deleted: string[] = [];
      calendar.deleteEvent = async (id) => void deleted.push(id);
      const answers = [
        call("upsert_task", add),
        call("manage_calendar_event", { action: "delete", eventId: gym?.id }),
      ];
      await asked;
      await end();
      release();
      for (const answer of await Promise.all(answers)) expect(answer).toMatchObject(gone);
      await Bun.sleep(50);
      expect(store.list("tasks")).toEqual([]);
      expect(proposalCount()).toBe(0);
      expect(deleted).toEqual([]);
    });

  test("a commit under way when the server stops is refused", async () => {
    await on();
    const block = {
      kind: "create_task",
      naturalText: "Call Sam tomorrow 3pm",
    };
    const { proposalId } = await assistant().call("propose_changes", { intents: [block] });
    const { backend, abort } = guarded();
    const { asked, release } = holdEvents();
    const commit = backend.commitProposal({ proposalId: String(proposalId) });
    await asked;
    abort();
    release();
    expect(commit).rejects.toThrow("turned off");
    await commit.catch(() => undefined);
    expect(store.list("tasks")).toEqual([]);
    expect(proposals.get(String(proposalId))?.proposal.status).toBe("pending");
  });
});

describe("a calendar hidden during a request", () => {
  test("has its events left out", async () => {
    await on();
    const { call } = assistant();
    const { asked, release } = holdEvents();
    const answer = call("get_schedule", today);
    await asked;
    desk = { ...DESK, hiddenCalendars: ["work"] };
    release();
    const schedule = await answer;
    expect(titles(schedule)).toEqual(["Gym"]);
    expect(schedule.coverage).toEqual({ level: "full" });
    expect(JSON.stringify(schedule)).not.toContain("Work");
  });

  test("is named as missing when it only began to show", async () => {
    await on();
    const { call } = assistant();
    desk = { ...DESK, hiddenCalendars: ["work"] };
    const { asked, release } = holdEvents();
    const answer = call("get_schedule", today);
    await asked;
    desk = DESK;
    release();
    expect(await answer).toMatchObject({ coverage: { level: "partial", missing: ["Work"] } });
  });

  test("can't be changed, nor be moved into", async () => {
    await on({ allowCalendarWrites: true });
    const { call } = assistant();
    const all = () => calendar.events("2026-10-01T00:00:00Z", "2026-11-30T00:00:00Z");
    const before = await all();
    const idOf = (title: string) => before.find((event) => event.title === title)?.id;
    const hands = idOf("All Hands");
    for (const args of [
      { action: "delete", eventId: hands },
      { action: "update", eventId: hands, title: "Mine" },
      { action: "update", eventId: idOf("Gym"), calendarId: "work" },
    ]) {
      desk = DESK;
      const { asked, release } = holdEvents();
      const answer = call("manage_calendar_event", args);
      await asked;
      desk = { ...DESK, hiddenCalendars: ["work"] };
      release();
      const refused = await answer;
      expect(refused).toMatchObject({ error: { code: "NOT_FOUND" } });
      expect(JSON.stringify(refused)).not.toContain("Work");
    }
    expect(await all()).toEqual(before);
  });

  test("is no longer named by proposals made before", async () => {
    const task = addTask("Deep work");
    const { events } = calendar;
    calendar.events = async (start, end, ids) => {
      if (ids?.includes("personal")) throw new Error("no calendar");
      return events.call(calendar, start, end, ids);
    };
    await on();
    const { call, request } = assistant();
    const plan = { taskUuids: [task], idempotencyKey: "k" };
    const first = await call("propose_schedule", plan);
    expect(first.coverage).toEqual({ level: "partial", missing: ["Personal"] });
    // Nothing on this Mac opens one yet.
    expect(first).not.toHaveProperty("deepLink");
    const uri = `cal://proposals/${first.proposalId}`;
    const resource = async () => JSON.stringify(await request("resources/read", { uri }));
    expect(await resource()).toContain("Personal");

    desk = { ...DESK, hiddenCalendars: ["personal"] };
    const again = await call("propose_schedule", plan);
    expect(again.proposalId).toBe(first.proposalId);
    expect(again.coverage).toEqual({ level: "partial" });
    expect(JSON.stringify(again)).not.toContain("Personal");
    expect(await resource()).toContain(String(first.proposalId));
    expect(await resource()).not.toContain("Personal");
  });
});

describe("a time taken since it was proposed", () => {
  const event = {
    calendarId: "work",
    title: "Surprise",
    start: "2026-10-28T13:30:00-07:00",
    end: "2026-10-28T14:30:00-07:00",
    allDay: false,
  };
  const propose = async (call: ReturnType<typeof assistant>["call"]) => {
    const plan = { taskUuids: [addTask("Write")], horizonDays: 1, earliestStart: event.start };
    const proposal = await call("propose_schedule", plan);
    expect(proposal.diff).toMatchObject([{ start: event.start, end: event.end }]);
    return String(proposal.proposalId);
  };

  test("makes the proposal stale, and writes nothing", async () => {
    await on();
    const { call } = assistant();
    const proposalId = await propose(call);
    await calendar.createEvent({ ...event, busy: true });
    const stale = { error: { code: "PROPOSAL_STALE" } };
    expect(await call("commit_proposal", { proposalId })).toMatchObject(stale);
    expect(await call("commit_proposal", { proposalId })).toMatchObject(stale);
    expect(store.list("time_blocks")).toEqual([]);
    expect(entries).toEqual([]);
  });

  test("doesn't count when it is free, next to it, or accepted", async () => {
    await on();
    const { call } = assistant();
    const proposalId = await propose(call);
    await calendar.createEvent({ ...event, busy: false });
    await calendar.createEvent({
      ...event,
      start: event.end,
      end: "2026-10-28T15:00:00-07:00",
      busy: true,
    });
    expect(await call("commit_proposal", { proposalId })).toMatchObject({ status: "applied" });

    const [block] = store.list("time_blocks");
    if (block) store.remove("time_blocks", block.uuid);
    const other = await propose(call);
    await calendar.createEvent({ ...event, busy: true });
    // Even with allowPartialCoverage, a newly observed conflict on a readable calendar stays stale.
    expect(
      await call("commit_proposal", { proposalId: other, allowPartialCoverage: true }),
    ).toMatchObject({ error: { code: "PROPOSAL_STALE" } });
    // Whereas allowPartialCoverage still permits committing when calendar access itself is denied.
    calendar.access = async () => "denied";
    const blind = await propose(call);
    expect(
      await call("commit_proposal", { proposalId: blind, allowPartialCoverage: true }),
    ).toMatchObject({ status: "applied" });
  });

  test("and calendars that can't be read any more stop it too", async () => {
    await on();
    const { call } = assistant();
    const proposalId = await propose(call);
    calendar.access = async () => "denied";
    const refused = await call("commit_proposal", { proposalId });
    expect(refused).toMatchObject({ error: { code: "LOCAL_FINALIZATION_REQUIRED" } });
    expect(JSON.stringify(refused)).toContain("Calendar access");
    expect(JSON.stringify(refused)).not.toContain("deepLink");
    expect(store.list("time_blocks")).toEqual([]);
  });

  test("but a time asked for in spite of an event can be had, on any day", async () => {
    await on();
    const { call } = assistant();
    for (const [day, start] of [
      ["2026-10-29", "2026-10-29T15:00:00-07:00"],
      // Further off than planning looks.
      ["2026-12-15", "2026-12-15T15:00:00-08:00"],
    ] as const) {
      const end = new Date(Date.parse(start) + 3_600_000).toISOString();
      await calendar.createEvent({ ...event, start, end, busy: true });
      const added = await call("upsert_task", { naturalText: `Call Sam ${day} 3pm` });
      expect(added).toMatchObject({ status: "applied" });
    }
    expect(store.list("time_blocks").map((each) => Date.parse(each.start_at))).toEqual([
      Date.parse("2026-10-29T15:00:00-07:00"),
      Date.parse("2026-12-15T15:00:00-08:00"),
    ]);
  });
});

describe("undo, with a window open", () => {
  // The main window: its undo history, reached as over IPC.
  function openWindow(waitMs?: number) {
    const page = { open: true };
    const turn = gate();
    const heard = new Map<string, (payload: unknown) => void>();
    const turns = createHistoryTurns<typeof page>({
      windows: () => (page.open ? [page] : []),
      send: (_window, channel, payload) => {
        setTimeout(() => heard.get(channel)?.(payload));
      },
      waitMs,
    });
    const history = new History(storeSource(store));
    serveHistoryTurns(history, {
      onHistoryTurn: (listener) => {
        heard.set(channels.historyTurn, (id) => {
          listener(Number(id));
          turn.open();
        });
        return () => undefined;
      },
      takeHistoryTurn: (id) => turns.take(page, id),
    });
    commitInTurn = turns.inTurn;
    turns.claim(page);
    // Once the window has been asked for a turn, and a change that didn't wait for it would
    // have been made.
    const asked = async () => {
      await turn.passed;
      await Bun.sleep(20);
    };
    return { history, turns, page, asked };
  }
  function gate() {
    let open = () => {};
    const passed = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { open, passed };
  }

  test("an assistant's change waits for the edit under way, and undoes first", async () => {
    const task = addTask("Draft");
    const { history, asked } = openWindow();
    await on();
    const { call } = assistant();
    const slow = gate();
    // The edit's writes are made, but it isn't done yet.
    const edit = history.transact("Edit To-Do", async (tx) => {
      await tx.update("tasks", task, { title: "User's" });
      await slow.passed;
    });
    const change = call("upsert_task", { taskUuid: task, notes: "Assistant's" });
    await asked();
    expect(store.get("tasks", task)?.notes).toBeUndefined();
    slow.open();
    await edit;
    expect(await change).toMatchObject({ status: "applied" });
    await history.settled();
    const now = () => {
      const { title, notes } = store.get("tasks", task) ?? {};
      return { title, notes };
    };
    expect(now()).toEqual({ title: "User's", notes: "Assistant's" });
    await history.undo();
    expect(now()).toEqual({ title: "User's", notes: undefined });
    await history.undo();
    expect(now()).toEqual({ title: "Draft", notes: undefined });
  });

  test("a change never lands between the two halves of an edit", async () => {
    const task = addTask("Draft");
    const { history, asked } = openWindow();
    await on();
    const { call } = assistant();
    const slow = gate();
    const edit = history.transact("Edit To-Do", async (tx) => {
      await tx.update("tasks", task, { title: "User's" });
      await slow.passed;
      await tx.update("tasks", task, { notes: "User's notes" });
    });
    const change = call("upsert_task", { taskUuid: task, notes: "Assistant's" });
    await asked();
    slow.open();
    await edit;
    // It was based on the to-do before the second half.
    expect(await change).toMatchObject({ error: { code: "PROPOSAL_STALE" } });
    expect(store.get("tasks", task)).toMatchObject({ title: "User's", notes: "User's notes" });
    expect(history.nextUndo).toBe("Edit To-Do");
    await history.undo();
    expect(store.get("tasks", task)?.title).toBe("Draft");
    expect(store.get("tasks", task)?.notes).toBeUndefined();
  });

  test("an edit made during a commit comes after it", async () => {
    const task = addTask("Draft");
    const { history } = openWindow();
    const inTurn = commitInTurn;
    const [started, slow] = [gate(), gate()];
    commitInTurn = (commit) =>
      inTurn(async () => {
        started.open();
        await slow.passed;
        return commit();
      });
    await on();
    const change = assistant().call("upsert_task", { taskUuid: task, title: "Assistant's" });
    await started.passed;
    const edit = history.transact("Edit To-Do", (tx) =>
      tx.update("tasks", task, { title: "User's" }),
    );
    slow.open();
    expect(await change).toMatchObject({ status: "applied" });
    await edit;
    const title = () => store.get("tasks", task)?.title;
    expect(title()).toBe("User's");
    await history.undo();
    expect(title()).toBe("Assistant's");
    await history.undo();
    expect(title()).toBe("Draft");
  });

  test("a window that goes away leaves the change, and its step for the next", async () => {
    const { history, turns, page, asked } = openWindow();
    const slow = gate();
    void history.transact("Stuck", () => slow.passed);
    await on();
    const { call } = assistant();
    const change = call("upsert_task", { title: "New" });
    await asked();
    expect(store.list("tasks")).toEqual([]);
    page.open = false;
    turns.gone(page);
    expect(await change).toMatchObject({ status: "applied" });
    // Its turn, once reached, is no longer there to take.
    slow.open();
    await history.settled();
    expect(history.nextUndo).toBeUndefined();
    expect(store.list("tasks")).toHaveLength(1);
    expect(turns.claim(page)).toHaveLength(1);
  });

  test("a window that never gets to it means nothing is written, then or later", async () => {
    const { history } = openWindow(50);
    const slow = gate();
    void history.transact("Stuck", () => slow.passed);
    await on();
    const refused = await assistant().call("upsert_task", { title: "New" });
    expect(refused).toMatchObject({ error: { message: expect.stringContaining("busy") } });
    slow.open();
    await history.settled();
    await Bun.sleep(20);
    expect(store.list("tasks")).toEqual([]);
  });
});

describe("a flood of requests", () => {
  test("in one piece runs no more at once than the limit", async () => {
    let running = 0;
    let most = 0;
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    calendar.access = async () => {
      running++;
      most = Math.max(most, running);
      await gate;
      await Bun.sleep(1);
      running--;
      return "fullAccess";
    };
    await on();
    const { socket, read, answered } = await (async () => {
      const { socket } = await raw();
      const answered = new Set<unknown>();
      const read = lineReader(
        1 << 25,
        (line) => answered.add(JSON.parse(line).id),
        () => undefined,
      );
      return { socket, read, answered };
    })();
    socket.on("data", read);
    const lines = Array.from({ length: 50 }, (_, id) =>
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: "get_schedule", arguments: today },
      }),
    );
    socket.write(`${[auth(token()), ...lines].join("\n")}\n`);
    await Bun.sleep(100);
    expect(running).toBe(32);
    release();
    for (let tries = 0; answered.size < 50 && tries < 200; tries++) await Bun.sleep(10);
    expect(answered.size).toBe(50);
    expect(most).toBe(32);
  });

  test("beyond all reason is hung up on", async () => {
    await on();
    const { closed, socket } = await raw();
    // Short, so that one read brings them all; longer ones only stop the reading.
    socket.write(`${auth(token())}\n${"{}\n".repeat(600)}`);
    await closed;
    expect(socket.destroyed).toBe(true);
  });
});

describe("an endpoint that was tampered with", () => {
  const ping = async (at = dir) => {
    const child = spawnSync("node", [adapter], {
      env: { ...process.env, CAL_MCP_DIR: at },
      input: '{"jsonrpc":"2.0","id":1,"method":"ping"}\n',
      encoding: "utf8",
    });
    return { answer: JSON.parse(child.stdout) as Json, stderr: child.stderr };
  };

  test("is refused by the adapter", async () => {
    await on();
    const real = token();
    const refused = async (why: string, at?: string) => {
      const { answer, stderr } = await ping(at);
      expect(answer).toMatchObject(gone);
      expect(stderr).toContain(why);
    };
    chmodSync(dir, 0o755);
    await refused("folder for Local MCP is open to other users");
    chmodSync(dir, 0o700);

    const link = join(root, "link");
    symlinkSync(dir, link);
    await refused("folder for Local MCP isn't what Cal makes", link);
    await refused("folder for Local MCP isn't what Cal makes", `${link}/`);

    chmodSync(socketPath(), 0o666);
    await refused("socket is open to other users");
    chmodSync(socketPath(), 0o600);
    const moved = join(root, "moved.sock");
    renameSync(socketPath(), moved);
    symlinkSync(moved, socketPath());
    await refused("socket isn't what Cal makes");
    rmSync(socketPath());
    writeFileSync(socketPath(), "", { mode: 0o600 });
    await refused("socket isn't what Cal makes");
    rmSync(socketPath());
    renameSync(moved, socketPath());

    chmodSync(tokenPath(), 0o644);
    await refused("token is open to other users");
    chmodSync(tokenPath(), 0o600);
    for (const bad of ["", real.slice(1), `${real}\n`, "G".repeat(64), "A".repeat(64)]) {
      writeFileSync(tokenPath(), bad);
      await refused("token isn't one of Cal's");
    }
    rmSync(tokenPath());
    mkdirSync(tokenPath(), { mode: 0o700 });
    await refused("token isn't what Cal makes");
    rmSync(tokenPath(), { recursive: true });

    // As it was, it works.
    writeFileSync(tokenPath(), real, { mode: 0o600 });
    expect(await result(assistant().request("ping"))).toEqual({});
  });

  test("closing down leaves what isn't Cal's", async () => {
    await on();
    rmSync(tokenPath());
    mkdirSync(tokenPath());
    writeFileSync(join(tokenPath(), "precious"), "x");
    expect(await mcp.setPrefs({ enabled: false })).toMatchObject({ status: "stopped" });
    expect(readFileSync(join(tokenPath(), "precious"), "utf8")).toBe("x");
    // A regular file left at the socket path is also refused and never deleted.
    writeFileSync(socketPath(), "precious-file");
    expect(await on()).toMatchObject({ status: "error" });
    expect(existsSync(join(tokenPath(), "precious"))).toBe(true);
    expect(readFileSync(socketPath(), "utf8")).toBe("precious-file");
  });
});

describe("sharing busy times", () => {
  const HOUR_MS = 3_600_000;
  const DAY_MS = 24 * HOUR_MS;
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 400 && !done(); i++) await Bun.sleep(5);
    expect(done()).toBe(true);
  };
  const shared = (user: string) => server.has.get(user);
  // Time for anything that shouldn't happen to happen.
  const pause = () => Bun.sleep(40);
  const marks = () => JSON.parse(readFileSync(busyFile(), "utf8")).accounts;
  let service: BusySlots;
  let changes: number;
  // The service by itself, as `index.ts` uses it.
  const alone = (over: { everyMs?: number; retryMs?: number } = {}) => {
    changes = 0;
    service = createBusySlots(
      {
        session: server.session,
        calendar,
        desk: () => desk,
        now: () => clock,
        file: busyFile(),
        onError: (error) => errors.push(error),
        settleMs: 0,
        ...over,
      },
      () => changes++,
    );
    return service;
  };
  // The same, with sharing turned on for ana, who is signed in.
  const sharing = async () => {
    await alone().start();
    await service.share(true, "ana");
  };
  const clearing = () => service.status().clearingBusySlots;
  // Nothing can be saved while a folder is in the file's place.
  const block = () => {
    rmSync(busyFile(), { force: true });
    mkdirSync(busyFile());
  };
  const unblock = () => rmSync(busyFile(), { recursive: true });
  // Events of an hour, `from` hours from now, with everything on them that must stay here.
  const event = (from: number, over: Partial<ExternalEvent> = {}): ExternalEvent => ({
    id: `secret-id-${from}`,
    calendarId: "a",
    title: "Secret title",
    location: "Secret place",
    notes: "Secret notes",
    url: "https://secret.example",
    attendees: [{ name: "Secret person", status: "accepted", organizer: false }],
    start: new Date(clock + from * HOUR_MS).toISOString(),
    end: new Date(clock + (from + 1) * HOUR_MS).toISOString(),
    allDay: false,
    recurring: false,
    busy: true,
    ...over,
  });
  const span = (from: number, to = from + 1) => ({
    startAt: clock + from * HOUR_MS,
    endAt: clock + to * HOUR_MS,
  });
  let events: ExternalEvent[];
  beforeEach(() => {
    events = [event(1)];
    const named = (id: string) => ({
      id,
      title: `Secret calendar ${id}`,
      color: "#000000",
      account: "Secret account",
      writable: true,
    });
    calendar.calendars = async () => ["a", "b", "free"].map(named);
    calendar.events = async (_start, _end, ids) =>
      events.filter(({ calendarId }) => !ids || ids.includes(calendarId));
    server.signIn("ana");
  });
  afterEach(() => service?.stop());

  test("is off by default, whatever else is on", async () => {
    await mcp.start();
    await on({ allowCalendarWrites: true, allowMeetingSummaries: true });
    await pause();
    expect(mcp.state().shareBusySlots).toBe(false);
    expect(server.calls).toEqual([]);
    // Nor does it need the local server.
    await mcp.setPrefs({ enabled: false });
    await mcp.setShareBusySlots(true, "ana");
    await until(() => shared("ana") !== undefined);
    expect(mcp.state()).toMatchObject({ status: "stopped", shareBusySlots: true });
  });

  test("sends the times of busy events that show, joined, and nothing else", async () => {
    desk = { ...DESK, hiddenCalendars: ["b"], freeCalendars: ["free"] };
    events = [
      event(1),
      event(1.5),
      event(5),
      event(8, { allDay: true }),
      event(10, { busy: false }),
      event(12, { myStatus: "declined" }),
      event(14, { calendarId: "b" }),
      event(16, { calendarId: "free" }),
      event(18, { myStatus: "tentative" }),
    ];
    await sharing();
    // Exactly these keys.
    expect(shared("ana")).toEqual([span(1, 2.5), span(5), span(18)]);
    expect(readFileSync(busyFile(), "utf8")).not.toContain("ecret");
  });

  test("asks for a month, cuts what goes past it, and sends 500 at most", async () => {
    let asked: string[] = [];
    calendar.events = async (start, end) => {
      asked = [start, end];
      return events;
    };
    events = [event(-30, { end: new Date(clock + 40 * DAY_MS).toISOString() })];
    await sharing();
    expect(asked.map((time) => Date.parse(time))).toEqual([clock - DAY_MS, clock + 30 * DAY_MS]);
    expect(shared("ana")).toEqual([{ startAt: clock - DAY_MS, endAt: clock + 30 * DAY_MS }]);
    events = Array.from({ length: 600 }, (_, n) => {
      const end = new Date(clock + n * HOUR_MS + 60_000).toISOString();
      return event(n, { end });
    });
    await service.start();
    expect(shared("ana")).toHaveLength(500);
    expect(shared("ana")?.[0]?.startAt).toBe(clock);
  });

  test("sends nothing while it can't know which calendars show", async () => {
    desk = undefined;
    await sharing();
    expect(server.calls).toEqual([]);
    desk = DESK;
    service.changed();
    await until(() => shared("ana")?.length === 1);
    // Unknown again in the middle of a read.
    calendar.events = async () => {
      desk = undefined;
      return events;
    };
    await service.start();
    expect(shared("ana")).toEqual([span(1)]);
  });

  test("follows the calendars, and the ones hidden", async () => {
    events = [event(1), event(5, { calendarId: "b" })];
    await sharing();
    expect(shared("ana")).toHaveLength(2);
    desk = { ...DESK, hiddenCalendars: ["b"] };
    service.changed();
    await until(() => shared("ana")?.length === 1);
    // The same times aren't sent over and over.
    const { length } = server.calls;
    service.changed();
    await pause();
    expect(server.calls).toHaveLength(length);
    events = [];
    service.changed();
    await until(() => shared("ana")?.length === 0);
  });

  test("a calendar hidden during a read is left out", async () => {
    events = [event(1), event(5, { calendarId: "b" })];
    const held = holdEvents();
    const started = sharing();
    await held.asked;
    desk = { ...DESK, hiddenCalendars: ["b"] };
    held.release();
    await started;
    expect(shared("ana")).toEqual([span(1)]);
  });

  test("turned off, it clears at once, even with an upload under way", async () => {
    await mcp.setShareBusySlots(true, "ana");
    await until(() => shared("ana") !== undefined);
    let open = () => {};
    server.gate = new Promise((resolve) => {
      open = resolve;
    });
    events = [event(3)];
    // On again with the server slow to answer, then off before it does.
    await mcp.setShareBusySlots(false, "ana");
    await mcp.setShareBusySlots(true, "ana");
    expect(await mcp.setShareBusySlots(false, "ana")).toMatchObject({
      clearingBusySlots: true,
    });
    open();
    await until(() => !mcp.state().clearingBusySlots);
    expect(shared("ana")).toBeUndefined();
    expect(server.calls.at(-1)).toBe("clear ana");
    expect(marks()).toEqual({});
  });

  test("Clear now turns it off too, so nothing comes back", async () => {
    await mcp.setShareBusySlots(true, "ana");
    await until(() => shared("ana") !== undefined);
    expect(await mcp.clearBusySlots("ana")).toMatchObject({
      shareBusySlots: false,
      clearingBusySlots: false,
    });
    expect(shared("ana")).toBeUndefined();
    // Deleted once, not once for the switch and again for the button.
    expect(server.calls).toEqual(["replace ana", "clear ana"]);
    // With sharing off already, it still deletes what other Macs shared.
    await mcp.clearBusySlots("ana");
    expect(server.calls).toEqual(["replace ana", "clear ana", "clear ana"]);
  });

  test("cleared again while a deletion is under way, it deletes again", async () => {
    await sharing();
    const { clearBusySlots } = server.session;
    const landed = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    // The first deletion is done on the server, but its answer is slow.
    server.session.clearBusySlots = async () => {
      server.session.clearBusySlots = clearBusySlots;
      await clearBusySlots();
      landed.resolve();
      await answer.promise;
    };
    const first = service.clear("ana");
    await landed.promise;
    // Another Mac shares some more.
    server.has.set("ana", [span(1)]);
    const second = service.clear("ana");
    answer.resolve();
    await Promise.all([first, second]);
    expect(server.calls).toEqual(["replace ana", "clear ana", "clear ana"]);
    expect(shared("ana")).toBeUndefined();
    expect(clearing()).toBe(false);
    expect(marks()).toEqual({});
  });

  test("turned off offline, it clears once back online, even after a restart", async () => {
    await sharing();
    server.online = false;
    await service.share(false, "ana");
    expect(clearing()).toBe(true);
    expect(marks()).toEqual({ ana: "clearing" });
    service.stop();

    await alone().start();
    expect(service.status()).toEqual({ shareBusySlots: false, clearingBusySlots: true });
    expect(shared("ana")).toHaveLength(1);
    server.online = true;
    service.connection(true);
    await until(() => !clearing());
    expect(shared("ana")).toBeUndefined();
    expect(marks()).toEqual({});
    expect(errors).toEqual([]);
  });

  test("each account chooses for itself, and none inherits another's choice", async () => {
    await mcp.start();
    await mcp.setShareBusySlots(true, "ana");
    await until(() => shared("ana") !== undefined);
    server.signIn("ben");
    expect(mcp.state().shareBusySlots).toBe(false);
    // As at launch, on the clock and when calendars change.
    mcp.stop();
    mcp = make();
    await mcp.start();
    await pause();
    expect(mcp.state()).toMatchObject({ shareBusySlots: false, clearingBusySlots: false });
    expect(shared("ben")).toBeUndefined();
    expect(server.calls).toEqual(["replace ana"]);
    expect(marks()).toEqual({ ana: "shared" });
    // A window still on ana's settings can't turn it on for ben.
    await expect(mcp.setShareBusySlots(true, "ana")).rejects.toMatchObject({
      code: "account_changed",
    });
    expect(server.calls).toEqual(["replace ana"]);
    server.signIn("ana");
    expect(mcp.state().shareBusySlots).toBe(true);
  });

  test("another account signing in is told of at once, and shares nothing", async () => {
    await sharing();
    const before = changes;
    server.signIn("ben");
    service.changed();
    expect(changes).toBe(before + 1);
    expect(service.status().shareBusySlots).toBe(false);
    await pause();
    await service.start();
    expect(server.calls).toEqual(["replace ana"]);
  });

  test("a deletion waits for its own account, whatever others choose", async () => {
    await sharing();
    server.online = false;
    await service.share(false, "ana");
    server.online = true;
    server.signIn("ben");
    await service.share(true, "ben");
    expect(service.status()).toEqual({ shareBusySlots: true, clearingBusySlots: true });
    expect(marks()).toEqual({ ana: "clearing", ben: "shared" });
    await service.share(false, "ben");
    expect(shared("ben")).toBeUndefined();
    expect(shared("ana")).toHaveLength(1);
    expect(marks()).toEqual({ ana: "clearing" });
    server.signIn(undefined);
    service.changed();
    await pause();
    expect(clearing()).toBe(true);
    server.signIn("ana");
    service.changed();
    await until(() => !clearing());
    expect(server.has.size).toBe(0);
  });

  test("turned on again before it could clear, it clears first", async () => {
    await sharing();
    server.online = false;
    await service.clear("ana");
    await service.share(true, "ana");
    // The deletion still owed is kept beside the new choice.
    expect(marks()).toEqual({ ana: "resharing" });
    expect(service.status()).toEqual({ shareBusySlots: true, clearingBusySlots: true });
    server.online = true;
    server.calls.length = 0;
    await service.start();
    expect(server.calls).toEqual(["clear ana", "replace ana"]);
    expect(marks()).toEqual({ ana: "shared" });
  });

  test("an upload whose answer was lost doesn't keep hidden calendars published", async () => {
    events = [event(1, { calendarId: "b" })];
    desk = { ...DESK, hiddenCalendars: ["b"] };
    await sharing();
    expect(shared("ana")).toEqual([]);
    const { replaceBusySlots } = server.session;
    server.session.replaceBusySlots = async (...args) => {
      server.session.replaceBusySlots = replaceBusySlots;
      await replaceBusySlots(...args);
      throw new SessionError("offline");
    };
    desk = DESK;
    service.changed();
    await until(() => shared("ana")?.length === 1);
    // Hidden again: the same times as the last upload that was answered.
    desk = { ...DESK, hiddenCalendars: ["b"] };
    service.changed();
    await until(() => shared("ana")?.length === 0);
    expect(server.calls).toEqual(["replace ana", "replace ana", "replace ana"]);
  });

  test("what was read for one sign-in is never sent under another", async () => {
    for (const next of ["ben", "ana"]) {
      server.signIn("ana");
      server.calls.length = 0;
      const held = holdEvents();
      const started = sharing();
      await held.asked;
      server.signIn(next);
      held.release();
      await started;
      expect(server.calls).toEqual([]);
      service.stop();
    }
  });

  test("without a note on disk it can't be turned on, and nothing is uploaded", async () => {
    await alone().start();
    block();
    expect(() => service.share(true, "ana")).toThrow("couldn't save");
    expect(service.status().shareBusySlots).toBe(false);
    await service.start();
    expect(server.calls).toEqual([]);
    unblock();
    await service.share(true, "ana");
    expect(server.calls).toEqual(["replace ana"]);
    expect(marks()).toEqual({ ana: "shared" });
  });

  const damaged = [
    ["cut short", '{"deviceId":"mac","accounts":{"ana":"clea'],
    ["of another kind", "[]"],
    ["with a mark it doesn't know", '{"deviceId":"mac","accounts":{"ana":"later"}}'],
    ["without its accounts", '{"deviceId":"mac"}'],
  ] as const;
  test.each(damaged)("a file %s is left alone, and nothing is uploaded", async (_, content) => {
    writeFileSync(busyFile(), content);
    mcp = make();
    await mcp.start();
    expect(mcp.state()).toMatchObject({
      shareBusySlots: false,
      busySlotsError: expect.stringContaining("can't read"),
    });
    await expect(mcp.setShareBusySlots(true, "ana")).rejects.toMatchObject({
      code: "not_saved",
      message: expect.stringContaining("mcp-busy-slots.json"),
    });
    // What the server has can still be deleted.
    server.has.set("ana", [span(1)]);
    await mcp.clearBusySlots("ana");
    expect(server.calls).toEqual(["clear ana"]);
    expect(mcp.state().busySlotsError).toContain("can't read");
    expect(readFileSync(busyFile(), "utf8")).toBe(content);
  });

  test("once the file can be read, its deletions go on, and newer choices win", async () => {
    block();
    await alone({ retryMs: 5 }).start();
    // Turned off, as far as the user knows, while the file still says otherwise.
    await service.clear("ana");
    unblock();
    writeFileSync(
      busyFile(),
      JSON.stringify({ deviceId: "mac", accounts: { ana: "shared", ben: "clearing" } }),
    );
    await until(() => service.status().busySlotsError === undefined);
    expect(service.status()).toEqual({ shareBusySlots: false, clearingBusySlots: true });
    expect(marks()).toEqual({ ben: "clearing" });
    expect(server.calls).toEqual(["clear ana"]);
    server.signIn("ben");
    service.changed();
    await until(() => !clearing());
    expect(server.calls).toEqual(["clear ana", "clear ben"]);
  });

  test("a deletion that can't be saved is kept, tried again and warned of", async () => {
    await alone({ retryMs: 5 }).start();
    await service.share(true, "ana");
    server.online = false;
    block();
    await service.share(false, "ana");
    expect(service.status()).toEqual({
      shareBusySlots: false,
      clearingBusySlots: true,
      busySlotsError: expect.stringContaining("couldn't save"),
    });
    // Even with no one signed in to delete it.
    server.signIn(undefined);
    unblock();
    await until(() => service.status().busySlotsError === undefined);
    expect(marks()).toEqual({ ana: "clearing" });
    expect(clearing()).toBe(true);
    server.signIn("ana");
    server.online = true;
    service.changed();
    await until(() => !clearing());
    expect(shared("ana")).toBeUndefined();
    expect(marks()).toEqual({});
  });

  test("turned off with no note possible, it still clears at once, and says so", async () => {
    await sharing();
    block();
    await service.share(false, "ana");
    expect(shared("ana")).toBeUndefined();
    // The file may still say it is on, which the next launch would go by.
    expect(service.status()).toEqual({
      shareBusySlots: false,
      clearingBusySlots: false,
      busySlotsError: expect.stringContaining("couldn't save"),
    });
    unblock();
    await service.start();
    expect(service.status().busySlotsError).toBeUndefined();
    expect(marks()).toEqual({});
  });

  test("sends them again now and then, so they stay fresh", async () => {
    await alone({ everyMs: 10 }).start();
    await service.share(true, "ana");
    await until(() => server.calls.length >= 3);
    expect(new Set(server.calls)).toEqual(new Set(["replace ana"]));
  });
});
