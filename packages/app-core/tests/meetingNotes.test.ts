import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { MeetingNoteStructured } from "@cal/ai";
import { meetingNoteProblem } from "@cal/backend/sync";
import { compileIntents, compileMeetingTaskIntent } from "@cal/intents";
import { LocalStore, type SqlRow } from "@cal/sync";
import {
  applyToStore,
  createActions,
  History,
  type MeetingNote,
  MeetingNoteTooLongError,
  meetingNoteFor,
  meetingNoteRow,
  storeSource,
  syncedSummaryMarkdown,
} from "../src";

function setup() {
  const db = new Database(":memory:");
  const store = new LocalStore({
    run: (sql, params = []) => {
      db.query(sql).run(...params);
    },
    all: (sql, params = []) => db.query<SqlRow, SqlRow[keyof SqlRow][]>(sql).all(...params),
    transaction: (fn) => db.transaction(fn)(),
  });
  return { store };
}

const START = Date.parse("2026-10-28T09:31:00-07:00");
const input = { title: "Standup", startedAt: START, markdown: "# Standup" };

describe("synced summaries", () => {
  const notes: MeetingNoteStructured = {
    overview: "We planned it. See https://example.com/doc.",
    sections: [{ heading: "Links", bullets: ["Join https://us02web.zoom.us/j/1234?pwd=abc"] }],
    decisions: [{ summary: "Ship [the beta](docs.example.com/beta)", evidenceSegmentIds: [1] }],
    openQuestions: [],
    actions: [
      { title: "Raw action", owner: "other", assigneeName: "Sam", evidenceSegmentIds: [1] },
    ],
    followUps: [{ title: "Raw follow-up", evidenceSegmentIds: [1] }],
  };

  test("have the summary without links, action items, names on them or follow-ups", () => {
    const text = syncedSummaryMarkdown(notes, [{ id: 1, startMs: 5000 }], { title: "Standup" });
    expect(text).toBe(`# Standup

We planned it. See (link removed).

## Links

- Join Zoom

## Decisions

- Ship the beta (00:05)
`);
  });

  test("are exactly what was approved, and what a device can save", () => {
    const { store } = setup();
    const long = { ...notes, overview: "語 https://example.com/x ".repeat(5000) };
    const markdown = syncedSummaryMarkdown(long, [], { title: "Standup" });
    const row = meetingNoteRow({ ...input, markdown });
    expect(row.markdown).toBe(markdown);
    expect(new TextEncoder().encode(markdown).length).toBeLessThanOrEqual(32 * 1024);
    const uuid = store.insert("meeting_notes", row);
    expect(store.get("meeting_notes", uuid)?.markdown).toBe(markdown);
  });

  test("are at most 32 KiB, with no link in any field", () => {
    expect(() => meetingNoteRow({ ...input, markdown: "語".repeat(11_000) })).toThrow(
      MeetingNoteTooLongError,
    );
    for (const link of ["https://example.com/a", "zoommtg://zoom.us/join?confno=1", "[a](/b)"]) {
      const row = meetingNoteRow({
        ...input,
        title: `Standup ${link}`,
        templateName: link,
        markdown: link,
        eventExternalId: link,
        eventOccurrenceDate: link,
      });
      expect(meetingNoteProblem(row)).toBeUndefined();
      // Nothing is left of an id, rather than half of one.
      expect([row.event_external_id, row.event_occurrence_date]).toEqual([undefined, undefined]);
    }
  });

  test("go without an event id or date the server would refuse", () => {
    const idOf = (eventExternalId: string) =>
      meetingNoteRow({ ...input, eventExternalId }).event_external_id;
    expect(idOf("a".repeat(1024))).toHaveLength(1024);
    expect(idOf("語".repeat(342))).toBeUndefined();
    const dateOf = (eventOccurrenceDate: string) =>
      meetingNoteRow({ ...input, eventOccurrenceDate }).event_occurrence_date;
    expect(dateOf("2026-10-28T16:30:00.000Z")).toBe("2026-10-28T16:30:00.000Z");
    expect(dateOf("2026-02-30")).toBeUndefined();
  });
});

describe("the summary of an event", () => {
  const note = (over: Partial<MeetingNote>): MeetingNote => ({
    uuid: "n",
    created_at: 1,
    updated_at: 1,
    title: "Standup",
    meeting_started_at: START,
    markdown: "",
    ...over,
  });
  const event = { title: "Standup", start: "2026-10-28T09:30:00-07:00" };
  const linked = {
    event_external_id: "x",
    event_occurrence_date: "2026-10-28T16:30:00.000Z",
  };

  test("is found by the event's id and occurrence", () => {
    const notes = [note(linked)];
    expect(meetingNoteFor(notes, { ...event, title: "Renamed", externalId: "x" })?.uuid).toBe("n");
    const nextDay = { ...event, start: "2026-10-29T09:30:00-07:00", externalId: "x" };
    expect(meetingNoteFor(notes, nextDay)).toBeUndefined();
    expect(meetingNoteFor(notes, { ...event, externalId: "y" })).toBeUndefined();
  });

  test("is found by title and time where events have no id, unless that is ambiguous", () => {
    expect(meetingNoteFor([note(linked)], { ...event, title: " standup " })?.uuid).toBe("n");
    expect(meetingNoteFor([note(linked)], { ...event, title: "Other" })).toBeUndefined();
    const late = { ...event, start: "2026-10-28T09:00:00-07:00" };
    expect(meetingNoteFor([note(linked)], late)).toBeUndefined();
    const another = note({ uuid: "o", meeting_started_at: START + 60_000 });
    expect(meetingNoteFor([note({}), another], event)).toBeUndefined();
    // Two templates' summaries of one meeting: the latest.
    expect(meetingNoteFor([note({}), note({ uuid: "o", updated_at: 2 })], event)?.uuid).toBe("o");
  });

  test("is never one of another occurrence, however alike", () => {
    const occurrenceDate = "2026-10-29T16:30:00.000Z";
    // Moved to within minutes of the one before it, under the same title.
    const moved = { ...event, occurrenceDate };
    expect(meetingNoteFor([note(linked)], moved)).toBeUndefined();
    expect(meetingNoteFor([note(linked)], { ...moved, externalId: "x" })).toBeUndefined();
    const own = note({ ...linked, uuid: "own", event_occurrence_date: occurrenceDate });
    expect(meetingNoteFor([note(linked), own], moved)?.uuid).toBe("own");
    expect(meetingNoteFor([note(linked), own], { ...moved, externalId: "x" })?.uuid).toBe("own");
  });

  test("is ambiguous between two events or occurrences, even from the same minute", () => {
    const other = note({ ...linked, uuid: "o", event_external_id: "y" });
    expect(meetingNoteFor([note(linked), other], event)).toBeUndefined();
    const nextDay = "2026-10-29T16:30:00.000Z";
    const occurrence = note({ ...linked, uuid: "o", event_occurrence_date: nextDay });
    expect(meetingNoteFor([note(linked), occurrence], event)).toBeUndefined();
  });
});

describe("a change that goes with a proposal", () => {
  const compile = () =>
    compileIntents(
      {
        tasks: [],
        time_blocks: [],
        projects: [],
        areas: [],
        habits: [],
        habit_entries: [],
        habit_pauses: [],
      },
      compileMeetingTaskIntent(
        { owner: "self", title: "Review", payload: {} },
        { meetingTitle: "Standup" },
      ),
      { now: new Date(), timeZone: "UTC", origin: "app", coverage: { level: "full" } },
    );

  for (const inStore of [true, false])
    test(`is undone, redone and taken back with it (${inStore ? "store" : "history"})`, async () => {
      const { store } = setup();
      const source = {
        ...storeSource(store),
        ...(inStore && {
          applyProposal: async (
            ...args: Parameters<typeof applyToStore> extends [unknown, ...infer R] ? R : never
          ) => applyToStore(store, ...args),
        }),
      };
      const history = new History(source);
      const actions = createActions(history);
      let status = "pending";
      const external = {
        run: async () => {
          status = "applied";
        },
        inverse: async () => {
          status = "pending";
        },
      };
      const proposal = compile();
      await actions.applyProposal(proposal, undefined, external);
      expect([status, store.list("tasks").length]).toEqual(["applied", 1]);
      // The step is found by its change, and undone only while it is the last.
      const step = history.undoIdOf(external);
      expect(step).toBe(history.nextUndoId);
      await actions.createTask({ title: "Later", position: 0, when: "inbox" });
      expect(history.undoIdOf(external)).toBe(step);
      expect(await history.undo(step)).toBeUndefined();
      expect([status, store.list("tasks").length]).toEqual(["applied", 2]);
      await history.undo();
      await history.undo(step);
      expect([status, store.list("tasks").length]).toEqual(["pending", 0]);
      await history.redo();
      expect([status, store.list("tasks").length]).toEqual(["applied", 1]);
      await history.undo();
      // Refused, as it was used already.
      await expect(actions.applyProposal(proposal, undefined, external)).rejects.toThrow();
      expect([status, store.list("tasks").length]).toEqual(["pending", 0]);
    });
});
