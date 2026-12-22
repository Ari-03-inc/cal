import { describe, expect, test } from "bun:test";
import {
  buildQuickEntryPrompt,
  DEFAULT_PRIVACY,
  needsAvailability,
  type QuickEntryPromptInput,
} from "../src";

const TITLE = "Oncology appointment";
const NOTES = "Bring the scan results";
const START = "2026-10-29T09:00:00-07:00";
const END = "2026-10-29T09:45:00-07:00";
// A slot of its own, so it can be told apart from the event's.
const BUSY = { start: "2026-10-30T13:00:00-07:00", end: "2026-10-30T14:00:00-07:00" };

const input: QuickEntryPromptInput = {
  text: "Find time to call Sam tomorrow",
  nowIso: "2026-10-28T10:40:00-07:00",
  timeZone: "America/Los_Angeles",
  projects: [{ uuid: "p-1", title: "Launch" }],
  habits: [{ uuid: "h-1", title: "Stretch" }],
  privacy: DEFAULT_PRIVACY,
  events: [{ title: TITLE, notes: NOTES, start: START, end: END, busy: true }],
  freeBusy: [BUSY],
};
const sent = (privacy: Partial<QuickEntryPromptInput["privacy"]> = {}, over = {}) => {
  const { system, prompt } = buildQuickEntryPrompt({
    ...input,
    ...over,
    privacy: { ...DEFAULT_PRIVACY, ...privacy },
  });
  return `${system}\n${prompt}`;
};

describe("the Quick Entry prompt", () => {
  test("has the words, the time and zone, and the lists and habits by uuid", () => {
    const { prompt } = buildQuickEntryPrompt(input);
    for (const part of [
      "Find time to call Sam tomorrow",
      "2026-10-28T10:40:00-07:00",
      "Wednesday",
      "America/Los_Angeles",
      '{"uuid":"p-1","title":"Launch"}',
      '{"uuid":"h-1","title":"Stretch"}',
    ])
      expect(prompt).toContain(part);
  });

  test("the weekday is the user's, not UTC's", () => {
    // Already Thursday in UTC.
    const { prompt } = buildQuickEntryPrompt({ ...input, nowIso: "2026-10-28T21:00:00-07:00" });
    expect(prompt).toContain('"weekday":"Wednesday"');
  });

  test("by default nothing from the calendar gets in, even when it is passed", () => {
    const text = sent();
    for (const secret of [TITLE, NOTES, START, END, BUSY.start, BUSY.end, '"events"', '"busy"'])
      expect(text).not.toContain(secret);
  });

  test("each switch lets in only what it names", () => {
    const has = (text: string) => ({
      titles: text.includes(TITLE),
      notes: text.includes(NOTES),
      eventTimes: text.includes(START) || text.includes(END),
      busy: text.includes(BUSY.start) || text.includes(BUSY.end),
    });
    const none = { titles: false, notes: false, eventTimes: false, busy: false };
    expect(has(sent({ includeEventTitles: true }))).toEqual({ ...none, titles: true });
    expect(has(sent({ includeEventNotes: true }))).toEqual({ ...none, notes: true });
    expect(has(sent({ shareAvailability: true }))).toEqual({ ...none, busy: true });
    expect(
      has(sent({ includeEventTitles: true, includeEventNotes: true, shareAvailability: true })),
    ).toEqual({ titles: true, notes: true, eventTimes: true, busy: true });
  });

  test("availability goes only with a request that asks about time", () => {
    const all = { includeEventTitles: true, includeEventNotes: true, shareAvailability: true };
    const text = sent(all, { text: "Buy milk" });
    for (const secret of [START, END, BUSY.start, BUSY.end, '"busy"', '"start"'])
      expect(text).not.toContain(secret);
    expect(text).toContain(TITLE);
  });

  test("the times of an event that doesn't make the user busy are never sent", () => {
    const events = [{ title: TITLE, start: START, end: END, busy: false }];
    const text = sent({ includeEventTitles: true, shareAvailability: true }, { events });
    expect(text).toContain(TITLE);
    expect(text).toContain(BUSY.start);
    expect(text).not.toContain(START);
    expect(text).not.toContain(END);
  });

  test("knows which requests ask about time", () => {
    for (const text of [
      "Find time for the report this week",
      "find me some time to read",
      "When am I free on Friday?",
      "Is there an available slot tomorrow",
      "Schedule the review",
      "Reschedule my run",
      "Call Sam between meetings",
      "Gym after my dentist appointment",
      "groceries before my call",
      "Am I busy at 3?",
      "am I open tomorrow",
      "what's open?",
      "Does this conflict with anything",
      "when can I call mom",
      "Fit in a walk today",
    ])
      expect([text, needsAvailability(text)]).toEqual([text, true]);
    for (const text of [
      "Buy milk",
      "Buy free range eggs",
      "Read Between the Lines",
      "Leave the door open",
      "Call Sam tomorrow at 3",
      "Buy gluten-free bread",
      "Buy a freezer",
      "Open the garage",
      "Open a bank account",
      "pay rent every month",
      "read 20 pages",
    ])
      expect([text, needsAvailability(text)]).toEqual([text, false]);
  });

  test("fields nobody asked about don't ride along", () => {
    const text = sent(
      { shareAvailability: true },
      {
        projects: [{ uuid: "p-1", title: "Launch", notes: "private-project-notes" }],
        habits: [{ uuid: "h-1", title: "Stretch", unit: "private-unit" }],
        freeBusy: [{ ...BUSY, title: TITLE }],
      },
    );
    expect(text).not.toContain("private");
    expect(text).not.toContain(TITLE);
  });

  test("long notes are cut", () => {
    const events = [{ notes: `${"a".repeat(500)}TAIL`, start: START, end: END }];
    expect(sent({ includeEventNotes: true }, { events })).not.toContain("TAIL");
  });
});
