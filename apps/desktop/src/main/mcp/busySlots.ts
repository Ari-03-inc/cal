import { randomUUID } from "node:crypto";
import { toOffsetIso } from "@cal/domain";
import { mergeIntervals } from "@cal/mcp-server";
import { type Session, SessionError } from "@cal/sync";
import type { McpState } from "../../shared/mcp";
import { readJsonFileStrictly, writeJsonFile } from "../ai/files";
import { isObject } from "../ai/input";
import { accountChanged, LocalMcpError } from ".";
import { type VisibleCalendarsOptions, visibleCalendars } from "./visible";

/*
 * Shares when the user is busy with assistants on Remote MCP, which can't see this Mac's
 * calendars. Off for every account until it turns it on in Settings > Connected apps. Start and end times
 * are all that leaves the Mac, and only of events that take up time, in calendars that show.
 *
 * Turning it off deletes what was shared. What each account chose, and whether its times are
 * still to be deleted, is kept on disk, noted before anything is uploaded, so neither a lost
 * connection, nor a crash, nor another account signing in makes Cal forget. While that file
 * can't be read or written, nothing is uploaded, and Settings says so. Uploads and deletions go
 * one at a time, so nothing sent earlier lands after the deletion.
 */

const DAY_MS = 86_400_000;
const PAST_MS = DAY_MS;
const AHEAD_MS = 30 * DAY_MS;
// As many as the server takes (mcp/store.ts in the backend).
const MAX_SLOTS = 500;
const EVERY_MS = 15 * 60_000;
const RETRY_MS = 60_000;
// Changes to calendars come in bursts.
const SETTLE_MS = 1_000;

export interface BusySlot {
  startAt: number;
  endAt: number;
}

export interface BusySlotsOptions extends VisibleCalendarsOptions {
  session: Pick<Session, "account" | "replaceBusySlots" | "clearBusySlots">;
  // Where this Mac's id and what each account chose are kept.
  file: string;
  onError?: (error: unknown) => void;
  settleMs?: number;
  everyMs?: number;
  retryMs?: number;
}

// An account's choice. One that isn't known is "off", and "off" isn't saved.
const MARKS = [
  "off",
  // Sharing is on, so anything may have been uploaded.
  "shared",
  // Sharing is off, but what was uploaded isn't known to be gone.
  "clearing",
  // Turned on again before that was done: first the deletion, then "shared".
  "resharing",
] as const;
type Mark = (typeof MARKS)[number];
const isMark = (value: unknown): value is Mark => MARKS.some((mark) => mark === value);
const mustClear = (mark: Mark | undefined) => mark === "clearing" || mark === "resharing";
const isOn = (mark: Mark | undefined) => mark === "shared" || mark === "resharing";

const UNREADABLE =
  'Cal can\'t read "mcp-busy-slots.json" in its data folder, so it shares no busy times and may not know of some still to be deleted. It keeps trying. If this stays, move that file out of the folder, then use "Clear now" with each account that shared busy times.';
const UNSAVED =
  "Cal couldn't save your choice about busy times, and may forget it if it quits. It keeps trying. Check that your disk isn't full.";

// Throws unless the file is missing or wholly understood: a deletion could be lost otherwise.
function readSaved(file: string) {
  const saved = readJsonFileStrictly(file);
  const marks = new Map<string, Mark>();
  if (saved === undefined) return { deviceId: randomUUID() as string, marks };
  const { deviceId, accounts } = isObject(saved) ? saved : {};
  if (typeof deviceId !== "string" || !deviceId || !isObject(accounts))
    throw new Error("Not a file of busy times");
  for (const [user, mark] of Object.entries(accounts)) {
    if (!isMark(mark)) throw new Error("Not a file of busy times");
    marks.set(user, mark);
  }
  return { deviceId, marks };
}

export function createBusySlots(
  options: BusySlotsOptions,
  // Whether `status` has changed.
  onChange: () => void,
) {
  const { session, calendar, file, now, onError = () => {} } = options;
  const { settleMs = SETTLE_MS, everyMs = EVERY_MS, retryMs = RETRY_MS } = options;
  const { shownCalendars, takesTime } = visibleCalendars(options);
  // Undefined until the file could be read.
  let deviceId: string | undefined;
  let marks = new Map<string, Mark>();
  // Whether `marks` has anything the file doesn't.
  let unsaved = false;
  // Goes up with each clearing asked for, so one asked for during a deletion gets its own.
  let clearVersion = 0;
  let stopped = false;
  let online = false;
  let every: ReturnType<typeof setInterval> | undefined;
  let soon: ReturnType<typeof setTimeout> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  // What the server is known to have, and from which sign-in.
  let sent: string | undefined;

  const status = (): Pick<McpState, "shareBusySlots" | "clearingBusySlots" | "busySlotsError"> => {
    const { user } = session.account();
    const error = deviceId === undefined ? UNREADABLE : unsaved ? UNSAVED : undefined;
    return {
      shareBusySlots: user !== undefined && isOn(marks.get(user)),
      clearingBusySlots: [...marks.values()].some(mustClear),
      ...(error && { busySlotsError: error }),
    };
  };

  function load() {
    try {
      const saved = readSaved(file);
      deviceId = saved.deviceId;
      // What was asked for while it couldn't be read is newer.
      unsaved = marks.size > 0;
      marks = new Map([...saved.marks, ...marks]);
    } catch (error) {
      onError(error);
    }
  }
  const write = (next: Map<string, Mark>) => {
    if (deviceId === undefined) throw new Error("The file of busy times can't be read");
    const accounts = Object.fromEntries([...next].filter(([, mark]) => mark !== "off"));
    writeJsonFile(file, { deviceId, accounts });
    unsaved = false;
  };
  // Reads the file if that couldn't be done before, and saves what isn't yet.
  function settle() {
    if (deviceId === undefined) load();
    if (deviceId === undefined || !unsaved) return;
    try {
      write(marks);
    } catch (error) {
      onError(error);
    }
  }
  load();

  let told = JSON.stringify(status());
  const tell = () => {
    const current = JSON.stringify(status());
    if (current === told) return;
    told = current;
    onChange();
  };
  // Holds from now on, even if it can't be saved yet.
  const setMark = (user: string, mark: Mark) => {
    marks.set(user, mark);
    unsaved = true;
    settle();
    tell();
  };

  // The times to share, or undefined when the calendars can't be known.
  async function read(): Promise<BusySlot[] | undefined> {
    const at = now();
    const [from, to] = [at - PAST_MS, at + AHEAD_MS];
    const asked = await shownCalendars();
    if (!asked) return undefined;
    const iso = (ms: number) => toOffsetIso(new Date(ms));
    const ids = asked.map(({ id }) => id);
    const events = ids.length > 0 ? await calendar.events(iso(from), iso(to), ids) : [];
    // One hidden meanwhile is left out.
    const shown = (await shownCalendars())?.map(({ id }) => id);
    if (!shown) return undefined;
    const times = events
      .filter((event) => shown.includes(event.calendarId) && takesTime(event))
      .map((event) => ({
        start: Math.max(Date.parse(event.start), from),
        end: Math.min(Date.parse(event.end), to),
      }))
      .filter(({ start, end }) => end > start);
    return mergeIntervals(times)
      .slice(0, MAX_SLOTS)
      .map(({ start, end }) => ({ startAt: start, endAt: end }));
  }

  // Brings the server in line, for the account signed in. `refresh` sends the times even if
  // they are the same, so that they stay fresh there.
  async function sync(refresh: boolean) {
    const { user, generation } = session.account();
    if (!user) return;
    if (mustClear(marks.get(user))) {
      sent = undefined;
      const version = clearVersion;
      await session.clearBusySlots();
      // If it was asked for again meanwhile, the mark stays for the run that follows.
      if (clearVersion === version)
        setMark(user, marks.get(user) === "resharing" ? "shared" : "off");
    }
    const mayShare = () => {
      const current = session.account();
      const isSame = current.user === user && current.generation === generation;
      // Nothing is uploaded that isn't noted on disk: it might never be deleted.
      return !stopped && !unsaved && isSame && marks.get(user) === "shared";
    };
    if (!mayShare()) return;
    const slots = await read();
    if (!slots || !mayShare() || deviceId === undefined) return;
    const key = JSON.stringify([user, generation, slots]);
    if (!refresh && key === sent) return;
    // Until the server answers, there is no knowing what it has.
    sent = undefined;
    // Called in the same step as the check, so it is for the account that was checked.
    await session.replaceBusySlots(deviceId, slots);
    sent = key;
  }

  let queue: Promise<void> = Promise.resolve();
  const run = (refresh: boolean) => {
    queue = queue.then(async () => {
      if (stopped) return;
      clearTimeout(retry);
      settle();
      tell();
      let failed = false;
      try {
        await sync(refresh);
      } catch (error) {
        const code = error instanceof SessionError ? error.code : undefined;
        if (!code) onError(error);
        // Without a session there is nothing to try until someone signs in.
        failed = !code || code === "offline";
      }
      if (!stopped && (failed || unsaved || deviceId === undefined))
        retry = setTimeout(() => void run(refresh), retryMs);
    });
    return queue;
  };

  // The window may still show the account from before.
  const check = (accountId: string) => {
    if (session.account().user !== accountId) throw accountChanged();
  };

  // Turns sharing off and deletes what the account shared, from its other Macs too. Resolves once
  // that was tried; `status` says whether any is left to do.
  const clear = (accountId: string) => {
    check(accountId);
    clearVersion++;
    setMark(accountId, "clearing");
    return run(false);
  };

  // The calendars, or which of them show, may have changed; or who is signed in.
  const changed = () => {
    if (stopped) return;
    tell();
    if (soon) return;
    soon = setTimeout(() => {
      soon = undefined;
      void run(false);
    }, settleMs);
  };

  return {
    status,
    changed,
    clear,

    start() {
      every ??= setInterval(() => void run(true), everyMs);
      return run(true);
    },

    // Turns sharing on or off for `accountId`, which must be the one signed in. Throws, with
    // nothing changed, if turning it on can't be saved.
    share(enabled: boolean, accountId: string): Promise<void> {
      check(accountId);
      const mark = marks.get(accountId);
      if (enabled === isOn(mark)) return Promise.resolve();
      if (!enabled) return clear(accountId);
      settle();
      const next = new Map(marks);
      // As it is now: the file may only just have been read.
      next.set(accountId, mustClear(marks.get(accountId)) ? "resharing" : "shared");
      try {
        write(next);
      } catch (error) {
        onError(error);
        tell();
        throw new LocalMcpError(
          "not_saved",
          status().busySlotsError ?? "Cal couldn't save this, so sharing stays off. Try again.",
        );
      }
      marks = next;
      tell();
      return run(true);
    },

    // Whether Cal's server can be reached.
    connection(connected: boolean) {
      if (connected && !online) changed();
      online = connected;
    },

    stop() {
      stopped = true;
      clearInterval(every);
      clearTimeout(soon);
      clearTimeout(retry);
    },
  };
}

export type BusySlots = ReturnType<typeof createBusySlots>;
