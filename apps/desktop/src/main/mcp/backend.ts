import { readAccountSettings, type SerializedEntry } from "@cal/app-core";
import type {
  CalendarSource,
  DeviceCalendar,
  EventInput,
  ExternalEvent,
} from "@cal/calendar-source";
import {
  addDays,
  daysBetween,
  fromDayKey,
  localTimeZone,
  toDayKey,
  toOffsetIso,
  toZonedDayKey,
} from "@cal/domain";
import {
  type CalendarEventChange,
  type CalendarEventFields,
  type CalendarView,
  type CalMcpBackend,
  type CommitOutcome,
  type CommitRequest,
  chosenTimes,
  clashesOf,
  commitVerdict,
  isKnownClash,
  McpError,
  type MeetingsBackend,
  type StoredProposal,
  spanOf,
  ToolError,
} from "@cal/mcp-server";
import type { LocalStore } from "@cal/sync";
import { UNAVAILABLE } from "../../mcp/wire";
import type { DeskPrefs } from "../../shared/api";
import type { McpPrefs } from "../../shared/mcp";
import type { MeetingStore } from "../meetings/store";
import type { AccountWatch } from "./account";
import type { McpProposalStore } from "./store";
import { visibleCalendars } from "./visible";

/*
 * Cal's records, this Mac's calendars and its meetings, as the MCP server reads and changes
 * them. The user's choices in Settings are looked at on every call, and again right before
 * anything is written, so turning one off counts at once. Reading a calendar takes a while,
 * so whatever was true before it (who is signed in, which calendars show) is looked at again
 * after it.
 */

const DAY_MS = 86_400_000;
const YEAR_MS = 365 * DAY_MS;
const SEEN_MAX = 5_000;

export interface LocalBackendOptions {
  store: LocalStore;
  accounts: AccountWatch;
  proposals: McpProposalStore;
  calendar: CalendarSource;
  meetings: MeetingStore;
  prefs: () => McpPrefs;
  // Which calendars show, as the window last said. Undefined until it has.
  desk: () => DeskPrefs | undefined;
  now: () => number;
  // Runs a commit in turn with the main window's own edits, and gives that window its undo
  // step (turns.ts).
  commitInTurn: <T extends { entry?: SerializedEntry }>(commit: () => Promise<T>) => Promise<T>;
  // Cal changed a calendar event, for windows to read again.
  onCalendarWrite: () => void;
}

const off = (what: string) =>
  new ToolError("NOT_FOUND", `${what} is turned off in Cal, under Settings > Connected apps.`);
const iso = (ms: number) => toOffsetIso(new Date(ms));
// Stands for all of them where none can be named.
const ALL_CALENDARS = "Calendars on this Mac";

/**
 * Makes the backend of one request at a time: it is for the account signed in when the request
 * came, and `signal` aborts when the server it came to stops. After either, whatever the
 * request still has under way is refused before it reads or writes anything more.
 */
export function createLocalBackend(options: LocalBackendOptions) {
  const { store, accounts, proposals, calendar, meetings, prefs, desk, now } = options;
  const account = () => readAccountSettings(store.list("settings"));
  const timeZone = () => account().primaryZone ?? localTimeZone();

  const { shownCalendars, takesTime } = visibleCalendars({ calendar, desk, now });

  // When events were last seen to start, to find one again by its id.
  const seen = new Map<string, number>();
  const remember = (events: readonly ExternalEvent[]) => {
    for (const { id, start } of events) {
      // Moves it to the end, so the oldest are dropped first.
      seen.delete(id);
      seen.set(id, Date.parse(start));
    }
    for (const id of seen.keys()) {
      if (seen.size <= SEEN_MAX) break;
      seen.delete(id);
    }
  };

  async function readCalendar({ start, end }: { start: number; end: number }) {
    const none: CalendarView = {
      coverage: { level: "cal_only", missing: [ALL_CALENDARS] },
      events: [],
    };
    const asked = await shownCalendars().catch(() => undefined);
    if (!asked) return none;
    // One at a time, so a calendar that can't be read is known by name.
    const reads = await Promise.allSettled(
      asked.map(({ id }) => calendar.events(iso(start), iso(end), [id])),
    );
    // One hidden meanwhile is left out, and one that began to show wasn't read.
    const shown = await shownCalendars().catch(() => undefined);
    if (!shown) return none;
    const read = new Set(
      asked.flatMap(({ id }, at) => (reads[at]?.status === "fulfilled" ? [id] : [])),
    );
    const missing = shown.flatMap(({ id, title }) => (read.has(id) ? [] : [title]));
    if (shown.length > 0 && missing.length === shown.length) return none;
    const showDeclined = desk()?.showDeclined ?? false;
    const titles = new Map(shown.map(({ id, title }) => [id, title]));
    const events = reads
      .flatMap((read) => (read.status === "fulfilled" ? read.value : []))
      .filter(
        ({ calendarId, myStatus }) =>
          titles.has(calendarId) && (showDeclined || myStatus !== "declined"),
      );
    remember(events);
    return {
      coverage: missing.length > 0 ? { level: "partial", missing } : { level: "full" },
      events: events.map((event) => ({
        id: event.id,
        title: event.title,
        calendar: titles.get(event.calendarId),
        start: event.start,
        end: event.end,
        allDay: event.allDay,
        busy: takesTime(event),
      })),
    } satisfies CalendarView;
  }

  // An event by id, in one of `shown`.
  async function findEvent(eventId: string, shown: readonly DeviceCalendar[]) {
    const ids = shown.map(({ id }) => id);
    if (ids.length === 0) return undefined;
    const last = seen.get(eventId);
    const spans = [
      ...(last === undefined ? [] : [[last - DAY_MS, last + DAY_MS] as const]),
      [now() - YEAR_MS, now() + YEAR_MS] as const,
    ];
    for (const [start, end] of spans) {
      const events = await calendar.events(iso(start), iso(end), ids);
      const event = events.find((each) => each.id === eventId && ids.includes(each.calendarId));
      if (event) return event;
    }
    return undefined;
  }

  // Calendars keep all-day events between this Mac's midnights, whatever zone Cal shows.
  const stored = (time: string, allDay: boolean) =>
    allDay
      ? toOffsetIso(fromDayKey(toZonedDayKey(Date.parse(time), timeZone())))
      : toOffsetIso(new Date(time));

  // Moved by its start alone, an event keeps its length: in days if it is all-day, since a day
  // the clocks change on isn't 24 hours long.
  function movedEnd(old: ExternalEvent, from: string) {
    if (!old.allDay) return iso(Date.parse(from) + Date.parse(old.end) - Date.parse(old.start));
    // Between this Mac's midnights, as `stored` makes them, or up to a second before the last.
    const dayOf = (ms: number) => toDayKey(new Date(ms));
    const last = dayOf(Date.parse(old.end) - 1);
    const days = daysBetween(dayOf(Date.parse(old.start)), last) + 1;
    return toOffsetIso(fromDayKey(addDays(dayOf(Date.parse(from)), days)));
  }

  // The times to write, with an end that is after the start.
  function newTimes(event: Partial<CalendarEventFields>, old?: ExternalEvent) {
    const { start, end, allDay = old?.allDay ?? false } = event;
    if (!start && !end) return {};
    if (old && allDay !== old.allDay && !(start && end))
      throw new ToolError(
        "INVALID_INPUT",
        "Give both start and end to turn an all-day event into a timed one, or the other way.",
      );
    const from = start ? stored(start, allDay) : old?.start;
    const to = end ? stored(end, allDay) : from && old && movedEnd(old, from);
    if (!from || !to || Date.parse(to) <= Date.parse(from))
      throw new ToolError("INVALID_INPUT", "end must be after start.");
    return { start: from, end: to, allDay };
  }

  async function writeEvent(
    change: CalendarEventChange,
    alive: () => void,
  ): Promise<{ eventId: string }> {
    const allowed = () => {
      alive();
      const { enabled, allowCalendarWrites } = prefs();
      if (!enabled || !allowCalendarWrites) throw off("Editing calendar events");
    };
    allowed();
    const reachable = async () => {
      const found = await shownCalendars();
      if (!found) throw new ToolError("NOT_FOUND", "Cal can't reach the calendars on this Mac.");
      return found;
    };
    let shown = await reachable();
    // A calendar the user has hidden is as good as not there, and isn't named either.
    const writable = (id: string) => {
      const found = shown.find((each) => each.id === id);
      if (!found) throw new ToolError("NOT_FOUND", "There is no such calendar.");
      if (!found.writable)
        throw new ToolError("INVALID_INPUT", `The calendar "${found.title}" is read-only.`);
      return found;
    };

    if (change.action === "create") {
      const { event } = change;
      const preferred = desk()?.defaultCalendar;
      const free = shown.filter((each) => each.writable);
      const target = event.calendarId
        ? writable(event.calendarId)
        : (free.find(({ id }) => id === preferred) ?? free[0]);
      if (!target) throw new ToolError("NOT_FOUND", "No calendar that shows can be written to.");
      const { eventReminder } = account();
      const input: EventInput = {
        calendarId: target.id,
        title: event.title,
        start: stored(event.start, event.allDay),
        end: stored(event.end, event.allDay),
        allDay: event.allDay,
        location: event.location,
        notes: event.notes,
        busy: !event.allDay,
        ...(!event.allDay && { timeZone: timeZone() }),
        alarms: !event.allDay && eventReminder !== null ? [eventReminder] : [],
      };
      allowed();
      const created = await calendar.createEvent(input);
      remember([created]);
      options.onCalendarWrite();
      return { eventId: created.id };
    }

    const { eventId, span } = change;
    const old = await findEvent(eventId, shown);
    if (!old) throw new ToolError("NOT_FOUND", "There is no such event in the calendars showing.");
    // Looking for it took a while. Nothing is waited for between these checks and the write.
    shown = await reachable();
    writable(old.calendarId);
    if (change.action === "delete") {
      allowed();
      await calendar.deleteEvent(eventId, span);
      options.onCalendarWrite();
      return { eventId };
    }
    const { calendarId, title, location, notes } = change.event;
    if (calendarId !== undefined) writable(calendarId);
    const patch: Partial<EventInput> = {
      ...(calendarId !== undefined && { calendarId }),
      ...(title !== undefined && { title }),
      ...(location !== undefined && { location }),
      ...(notes !== undefined && { notes }),
      ...newTimes(change.event, old),
    };
    allowed();
    const updated = await calendar.updateEvent(eventId, patch, span);
    remember([updated]);
    options.onCalendarWrite();
    return { eventId: updated.id };
  }

  // A proposal without the names of calendars hidden since it was made.
  async function asShown(stored: StoredProposal): Promise<StoredProposal> {
    if (!stored.view.coverage.missing?.length) return stored;
    const shown = await shownCalendars().catch(() => undefined);
    const names = new Set([ALL_CALENDARS, ...(shown ?? []).map(({ title }) => title)]);
    const trim = ({ level, missing = [] }: CalendarView["coverage"]) => {
      const named = missing.filter((name) => names.has(name));
      return { level, ...(named.length > 0 && { missing: named }) };
    };
    const { proposal, view } = stored;
    return {
      ...stored,
      proposal: { ...proposal, coverage: trim(proposal.coverage) },
      view: { ...view, coverage: trim(view.coverage) },
    };
  }

  // Why the block times of a proposal can't be used any more, going by the calendars now.
  async function clashVerdict(request: CommitRequest): Promise<CommitOutcome | undefined> {
    const stored = proposals.get(request.proposalId);
    // The commit itself says what is wrong with it.
    if (!stored || commitVerdict(stored, request, now())) return undefined;
    const times = chosenTimes(stored.proposal, (uuid) => store.get("time_blocks", uuid));
    if (times.length === 0) return undefined;
    const { coverage, events } = await readCalendar(spanOf(times));
    if (coverage.level !== "full" && !request.allowPartialCoverage)
      return { status: "local_finalization_required" };
    // Even with `allowPartialCoverage`, newly observed conflicts on visible calendars stay stale.
    const isNew = clashesOf(times, events).some((clash) => !isKnownClash(stored, clash));
    return isNew ? { status: "stale" } : undefined;
  }

  return (signal: AbortSignal): CalMcpBackend => {
    const { user, generation } = accounts.current();
    const alive = () => {
      const current = accounts.current();
      if (signal.aborted || !prefs().enabled)
        throw new McpError(UNAVAILABLE, "Local MCP was turned off in Cal before this was done.");
      if (current.user !== user || current.generation !== generation)
        throw new McpError(UNAVAILABLE, "Another account signed in to Cal before this was done.");
    };
    return backendFor(alive);
  };

  // `alive` throws once the request may do no more.
  function backendFor(alive: () => void): CalMcpBackend {
    return {
      origin: "local_mcp",
      async settings() {
        alive();
        const { workingHours, weekStart } = account();
        const { start, end } = workingHours;
        return {
          timeZone: timeZone(),
          weekStartsOn: weekStart,
          workingHours: Object.fromEntries(
            [1, 2, 3, 4, 5].map((day) => [day, [{ startMin: start, endMin: end }]]),
          ),
        };
      },
      // Named one by one: synced meeting summaries are never among them.
      async snapshot() {
        alive();
        return {
          areas: store.list("areas"),
          projects: store.list("projects"),
          tasks: store.list("tasks"),
          time_blocks: store.list("time_blocks"),
          habits: store.list("habits"),
          habit_entries: store.list("habit_entries"),
          habit_pauses: store.list("habit_pauses"),
        };
      },
      async calendar(range) {
        alive();
        const view = await readCalendar(range);
        alive();
        return view;
      },
      async saveProposal(proposal) {
        alive();
        const saved = await asShown(proposals.save(proposal));
        alive();
        return saved;
      },
      async getProposal(id) {
        alive();
        const stored = proposals.get(id);
        const found = stored && (await asShown(stored));
        alive();
        return found;
      },
      async getProposalByKey(key) {
        alive();
        const stored = proposals.getByKey(key);
        const found = stored && (await asShown(stored));
        alive();
        return found;
      },
      async commitProposal(request) {
        alive();
        // Run async calendar verification BEFORE selecting headless vs active-window execution,
        // so if a window opens while checking calendars, the write routes through its History queue.
        const refused = await clashVerdict(request);
        const { outcome } = await options.commitInTurn(async () => {
          alive();
          if (!refused) return proposals.commit(request);
          if (refused.status === "stale") proposals.markStale(request.proposalId);
          return { outcome: refused };
        });
        alive();
        return outcome;
      },
      // Missing, not refused, while it is off: assistants aren't even told of the tool.
      get manageCalendarEvent() {
        const { enabled, allowCalendarWrites } = prefs();
        if (!enabled || !allowCalendarWrites) return undefined;
        return (change: CalendarEventChange) => writeEvent(change, alive);
      },
      get meetings() {
        return meetingsFor(meetings, prefs, alive);
      },
    };
  }
}

// The meetings' part, undefined unless the user shares summaries. Transcripts are left out
// of it unless they are shared too.
function meetingsFor(
  store: MeetingStore,
  prefs: () => McpPrefs,
  alive: () => void,
): MeetingsBackend | undefined {
  const shares = (key: "allowMeetingSummaries" | "allowMeetingTranscripts") => {
    const current = prefs();
    return current.enabled && current.allowMeetingSummaries && current[key];
  };
  if (!shares("allowMeetingSummaries")) return undefined;
  const allowTranscripts = shares("allowMeetingTranscripts");
  const summaries = () => {
    alive();
    if (!shares("allowMeetingSummaries")) throw off("Sharing meeting summaries");
  };
  const transcripts = () => {
    alive();
    if (!shares("allowMeetingTranscripts")) throw off("Sharing meeting transcripts");
  };
  // Meetings that have notes, newest first, each with its latest.
  function* summarized() {
    for (const { id, title, startedAt, durationMs } of store.listMeetings()) {
      const [notes] = store.listNotes(id);
      if (notes) yield { info: { id, title, startedAt, durationMs }, notes };
    }
  }
  const upTo = <T>(limit: number, found: Iterable<T>) => {
    const taken: T[] = [];
    for (const each of found) {
      if (taken.length >= limit) break;
      taken.push(each);
    }
    return taken;
  };

  return {
    enabled: true,
    allowTranscripts,
    async listNotes(limit) {
      summaries();
      return upTo(limit, summarized()).map(({ info, notes }) => ({
        ...info,
        summary: notes.markdown,
      }));
    },
    async getNotes(meetingId) {
      summaries();
      const meeting = store.getMeeting(meetingId);
      const [notes] = meeting ? store.listNotes(meetingId) : [];
      if (!meeting || !notes) return undefined;
      const { id, title, startedAt, durationMs } = meeting;
      const { markdown, structured } = notes;
      return { id, title, startedAt, durationMs, markdown, structured };
    },
    async searchNotes(query, limit) {
      summaries();
      const words = query.toLowerCase().split(/\s+/).filter(Boolean);
      const matches = function* () {
        for (const { info, notes } of summarized()) {
          const text = `${info.title}\n${notes.markdown}`.toLowerCase();
          if (!words.every((word) => text.includes(word))) continue;
          const at = notes.markdown.toLowerCase().indexOf(words[0] ?? "");
          yield { ...info, excerpt: notes.markdown.slice(Math.max(0, at - 100), at + 500) };
        }
      };
      return upTo(limit, matches());
    },
    ...(allowTranscripts &&
      ({
        async getTranscript(meetingId, { offset, limit }) {
          transcripts();
          const meeting = store.getMeeting(meetingId);
          if (!meeting) return undefined;
          const { id, title, startedAt, durationMs } = meeting;
          const segments = store.listSegments(meetingId);
          return {
            id,
            title,
            startedAt,
            durationMs,
            total: segments.length,
            segments: segments.slice(offset, offset + limit),
          };
        },
        async searchTranscripts(query, limit) {
          transcripts();
          return store
            .searchTranscripts(query)
            .slice(0, limit)
            .map(({ meetingTitle, meetingStartedAt, segment }) => ({
              id: segment.meetingId,
              title: meetingTitle,
              startedAt: meetingStartedAt,
              segment,
            }));
        },
      } satisfies Partial<MeetingsBackend>)),
  };
}
