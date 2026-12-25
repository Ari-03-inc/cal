import {
  type AskAiEnv,
  activeSet,
  hiddenWith,
  proposalFor,
  type ReviewLine,
  readEvents,
  reviewProposal,
  takesTime,
} from "@cal/app-core";
import type { CalendarSource } from "@cal/calendar-source";
import { type DayKey, isDayKey, toZonedDayKey } from "@cal/domain";
import type { Proposal, ProposedChange } from "@cal/intents";
import { chosenTimes, clashesOf, spanOf } from "@cal/mcp-server";
import type { RemoteProposal } from "../../../shared/mcp";
import { formatMinuteRange, formatWeekdayMonthDay } from "./time";
import { zonedMinutes } from "./zones";

/*
 * A change proposed over Remote MCP, worked out again on this Mac (ProposalReviewSheet). The
 * server chose its times without seeing any calendar, so only the request is taken from it.
 */

export type LocalEnv = Omit<AskAiEnv, "calendar"> & {
  calendar: Pick<CalendarSource, "access" | "calendars" | "events">;
};

// The calendars without those the user has hidden: an assistant isn't told about them, not
// even by a time it can't have. Read afresh, as the window may only just have opened.
const visible = ({ calendar, device, now }: LocalEnv): AskAiEnv["calendar"] => ({
  access: () => calendar.access(),
  events: async (start, end) => {
    const [calendars, events] = await Promise.all([
      calendar.calendars(),
      calendar.events(start, end),
    ]);
    const set = activeSet(device.calendarSets, device.calendarSet, now());
    const hidden = hiddenWith(set, calendars, device.hiddenCalendars);
    return events.filter(({ calendarId }) => !hidden.includes(calendarId));
  },
});

export async function compileRemote(remote: RemoteProposal, env: LocalEnv): Promise<Proposal> {
  const proposal = await proposalFor(remote.intents, { ...env, calendar: visible(env) });
  // Under the server's id, which the store refuses to apply twice, whichever window asks.
  return { ...proposal, id: remote.proposalId, label: remote.label };
}

/** An event that overlaps a time the proposal chose. */
export interface Clash {
  // The event and its times: one that has moved is another clash.
  key: string;
  title: string;
  start: number;
  end: number;
}

export interface CalendarCheck {
  // Whether every calendar the user shows could be read, now and when the times were chosen.
  full: boolean;
  clashes: Clash[];
}

/**
 * The shown events that overlap the blocks `proposal` adds, moves or resizes, as they are now.
 * The compiler plans around events, but a time the user asked for ("3 pm") stays as asked, so
 * the review has to say what it runs into.
 */
export async function checkCalendar(proposal: Proposal, env: LocalEnv): Promise<CalendarCheck> {
  const blocks = await env.source.list("time_blocks");
  const times = chosenTimes(proposal, (uuid) => blocks.find((block) => block.uuid === uuid));
  const planned = proposal.coverage.level === "full";
  // Nothing in it depends on a calendar.
  if (times.length === 0) return { full: planned, clashes: [] };
  const events = await readEvents({ calendar: visible(env), zone: env.zone }, spanOf(times));
  const clashes = (events ?? []).flatMap((event) =>
    clashesOf(times, [{ ...event, busy: takesTime(event, env) }]).map(({ start, end }) => ({
      key: `${event.id}/${start}/${end}`,
      title: event.title,
      start,
      end,
    })),
  );
  return { full: planned && events !== undefined, clashes };
}

/** Whether `now` has anything against the proposal that the user wasn't shown in `then`. */
export const isWorse = (then: CalendarCheck, now: CalendarCheck) =>
  (then.full && !now.full) ||
  now.clashes.some(({ key }) => !then.clashes.some((known) => known.key === key));

/** "Overlaps “Standup” on Mon, Dec 21, 3–4 PM" */
export function clashText({ title, start, end }: Clash, zone: string) {
  const [from, to] = [toZonedDayKey(start, zone), toZonedDayKey(end, zone)];
  const range = formatMinuteRange(
    zonedMinutes(new Date(start), zone),
    zonedMinutes(new Date(end), zone),
  );
  const days = [...new Set([from, to])].map(formatWeekdayMonthDay).join(" to ");
  return `Overlaps “${title || "Untitled"}” on ${days}, ${range}`;
}

export interface ReviewDay {
  // null for changes that belong to no day.
  day: DayKey | null;
  lines: ReviewLine[];
}

const DAY_FIELDS = ["start_at", "when_date", "date", "start_date"];

// The day a change is about: where it puts the record, or where the record was.
function dayOf(change: ProposedChange, stored: object | undefined, zone: string) {
  const after = change.kind === "remove" ? {} : change.after;
  const before = change.kind === "insert" ? {} : change.before;
  const fields: Record<string, unknown> = { ...stored, ...before, ...after };
  for (const field of DAY_FIELDS) {
    const value = fields[field];
    if (typeof value !== "string") continue;
    if (field !== "start_at") return isDayKey(value) ? value : null;
    const at = Date.parse(value);
    return Number.isNaN(at) ? null : toZonedDayKey(at, zone);
  }
  return null;
}

/** The changes by day, earliest first, and what may be wrong with them. */
export async function reviewByDay(
  proposal: Proposal,
  { source, zone }: Pick<AskAiEnv, "source" | "zone">,
) {
  const [projects, areas] = await Promise.all([source.list("projects"), source.list("areas")]);
  const { changes, warnings } = reviewProposal(proposal, [...projects, ...areas]);
  const byDay = new Map<DayKey | null, ReviewLine[]>();
  // One line for each change, in the same order.
  for (const [index, change] of proposal.changes.entries()) {
    const line = changes[index];
    if (!line) continue;
    // An update has only the fields that differ, so an unmoved day is in the record.
    const stored =
      change.kind === "update" ? await source.get(change.table, change.uuid) : undefined;
    const day = dayOf(change, stored, zone);
    byDay.set(day, [...(byDay.get(day) ?? []), line]);
  }
  const days: ReviewDay[] = [...byDay]
    .map(([day, lines]) => ({ day, lines }))
    .sort((a, b) => (a.day ?? "9999").localeCompare(b.day ?? "9999"));
  // With no changes, `reviewProposal` leaves out why, such as work that didn't fit.
  const why = proposal.summary.filter((line) => line !== "Nothing to change");
  return { days, warnings: days.length > 0 ? warnings : why };
}
