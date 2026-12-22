import {
  addDays,
  type DayKey,
  isDayKey,
  toZonedDayKey,
  toZonedOffsetIso,
  wallParts,
  zonedInstant,
} from "@cal/domain";
import type { Intent } from "./types";

/*
 * What came out of a meeting as things to add to Cal: to-dos for its action items, events
 * for the meetings it led to. Each is only an offer, on a card, until the user adds it.
 */

// The parts of a meeting's notes (`MeetingNoteStructured` in @cal/ai) proposals come from.
export interface MeetingOutcomes {
  actions: readonly {
    title: string;
    owner: "self" | "other";
    assigneeName?: string;
    dueDate?: string;
    estimateMin?: number;
    notes?: string;
    evidenceSegmentIds: readonly number[];
  }[];
  followUps: readonly {
    title: string;
    suggestedDate?: string;
    suggestedStartTime?: string;
    durationMin?: number;
    notes?: string;
    evidenceSegmentIds: readonly number[];
  }[];
}

// The details of a proposal. A task uses the first three, an event the next three.
export interface MeetingProposalPayload {
  assigneeName?: string;
  dueDate?: DayKey;
  estimateMin?: number;
  suggestedDate?: DayKey;
  // 24-hour "HH:MM".
  suggestedStartTime?: string;
  durationMin?: number;
  notes?: string;
  // The user has changed it, so making the notes again leaves it alone.
  edited?: boolean;
}

export interface MeetingProposalInput {
  kind: "task" | "event";
  owner: "self" | "other";
  title: string;
  payload: MeetingProposalPayload;
  evidenceSegmentIds: number[];
  idempotencyKey: string;
  transcriptRevision: number;
}

// Titles that say the same thing but for case, spacing and punctuation.
export function normalizedTitle(title: string) {
  const plain = title.normalize("NFKC").toLocaleLowerCase("en-US");
  const words = plain.match(/[\p{L}\p{N}\p{M}]+/gu);
  return words ? words.join(" ") : plain.trim();
}

/**
 * What a proposal's key says it proposes, whichever meeting's transcript it came from: the
 * same thing found in a new transcript has the same identity. It is that of the proposal as
 * it was made, whatever the user changed on it since.
 */
export const proposalIdentity = (idempotencyKey: string) =>
  idempotencyKey.split("|").slice(2).join("|") || idempotencyKey;

/**
 * The proposals in a meeting's notes. Their keys depend only on the meeting, its transcript
 * and what is proposed, so notes made again propose the same things under the same keys. What
 * two people each promised is two things, and so are two meetings on different days or times.
 */
export function meetingProposals(
  meeting: { id: string; transcriptRevision: number },
  { actions, followUps }: MeetingOutcomes,
): MeetingProposalInput[] {
  const { id, transcriptRevision } = meeting;
  const found = new Map<string, MeetingProposalInput>();
  const add = (
    kind: MeetingProposalInput["kind"],
    owner: MeetingProposalInput["owner"],
    title: string,
    payload: MeetingProposalPayload,
    evidence: readonly number[],
  ) => {
    const { assigneeName = "", suggestedDate = "", suggestedStartTime = "" } = payload;
    const apart =
      kind === "event"
        ? [suggestedDate, suggestedStartTime]
        : owner === "other"
          ? [normalizedTitle(assigneeName)]
          : [];
    const idempotencyKey = [
      id,
      transcriptRevision,
      kind,
      owner,
      normalizedTitle(title),
      ...apart,
    ].join("|");
    const same = found.get(idempotencyKey);
    // Said twice: one proposal, with all of its evidence and the details given first.
    const evidenceSegmentIds = [...new Set([...(same?.evidenceSegmentIds ?? []), ...evidence])];
    found.set(idempotencyKey, {
      kind,
      owner,
      title: same?.title ?? title,
      payload: { ...payload, ...same?.payload },
      evidenceSegmentIds,
      idempotencyKey,
      transcriptRevision,
    });
  };
  for (const { title, owner, assigneeName, dueDate, estimateMin, notes, ...each } of actions)
    add(
      "task",
      owner,
      title,
      {
        ...(assigneeName !== undefined && { assigneeName }),
        ...(dueDate !== undefined && { dueDate }),
        ...(estimateMin !== undefined && { estimateMin }),
        ...(notes !== undefined && { notes }),
      },
      each.evidenceSegmentIds,
    );
  for (const each of followUps) {
    const { title, suggestedDate, suggestedStartTime, durationMin, notes } = each;
    add(
      "event",
      "self",
      title,
      {
        ...(suggestedDate !== undefined && { suggestedDate }),
        ...(suggestedStartTime !== undefined && { suggestedStartTime }),
        ...(durationMin !== undefined && { durationMin }),
        ...(notes !== undefined && { notes }),
      },
      each.evidenceSegmentIds,
    );
  }
  return [...found.values()];
}

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

// A stored payload, without anything in it that isn't what it should be.
export function readProposalPayload(value: unknown): MeetingProposalPayload {
  const from: Record<string, unknown> =
    typeof value === "object" && value !== null ? { ...value } : {};
  const text = (name: string) => {
    const field = from[name];
    return typeof field === "string" && field.trim() ? { [name]: field } : {};
  };
  const day = (name: string) => {
    const field = from[name];
    return typeof field === "string" && isDayKey(field) ? { [name]: field } : {};
  };
  const minutes = (name: string) => {
    const field = from[name];
    return typeof field === "number" && Number.isInteger(field) && field > 0 && field <= 1440
      ? { [name]: field }
      : {};
  };
  const { suggestedStartTime: time, edited } = from;
  return {
    ...text("assigneeName"),
    ...day("dueDate"),
    ...minutes("estimateMin"),
    ...day("suggestedDate"),
    ...(typeof time === "string" && TIME.test(time) && { suggestedStartTime: time }),
    ...minutes("durationMin"),
    ...text("notes"),
    ...(edited === true && { edited }),
  };
}

interface Source {
  meetingTitle: string;
  // Where in the recording it was said, as shown ("04:15").
  evidence?: string;
}

// Where a to-do or event came from: the meeting's name and the time, never what was said.
const sourceLine = ({ meetingTitle, evidence }: Source) =>
  `From "${meetingTitle}"${evidence ? ` at ${evidence}` : ""}`;

const withSource = (notes: string | undefined, source: Source) =>
  [notes?.trim(), sourceLine(source)].filter(Boolean).join("\n\n");

type Proposed = Pick<MeetingProposalInput, "owner" | "title"> & { payload: unknown };

const TASK = "meeting-task";

/**
 * The intents that add an action item as a to-do, and with `schedule` find time for it in
 * the coming days. `compileIntents` turns them into a proposal to apply. What someone else
 * is to do becomes a to-do to wait for them.
 */
export function compileMeetingTaskIntent(
  { owner, title, payload }: Proposed,
  {
    schedule = false,
    horizonDays = 14,
    ...source
  }: Source & {
    schedule?: boolean;
    horizonDays?: number;
  },
): Intent[] {
  const { assigneeName, dueDate, estimateMin, notes } = readProposalPayload(payload);
  const name = owner === "self" ? title : `Waiting on ${assigneeName ?? "others"}: ${title}`;
  return [
    {
      kind: "create_task",
      tempId: TASK,
      title: name,
      notes: withSource(notes, source),
      when: schedule ? "anytime" : "inbox",
      ...(dueDate !== undefined && { deadline: dueDate }),
      ...(estimateMin !== undefined && { estimateMin }),
    },
    ...(schedule ? [{ kind: "schedule_plan" as const, taskUuids: [TASK], horizonDays }] : []),
  ];
}

const FOLLOW_UP_MIN = 30;
const WEEK = 7;

/**
 * An event for a follow-up meeting. Where no day was said it is a week after the meeting, or
 * the first such weekday still to come; without a time, it is at the meeting's own.
 */
export function meetingFollowUpEventDraft(
  { title, payload }: Pick<Proposed, "title" | "payload">,
  meeting: { title: string; startedAt: number; evidence?: string },
  timeZone: string,
  now: Date,
): { title: string; start: string; end: string; notes: string } {
  const { suggestedDate, suggestedStartTime, durationMin, notes } = readProposalPayload(payload);
  const [, hour, minute] = TIME.exec(suggestedStartTime ?? "") ?? [];
  const held = wallParts(meeting.startedAt, timeZone);
  // Meetings start on the quarter hour, whenever the recording did.
  const usual = Math.min(Math.round((held.hour * 60 + held.minute) / 15) * 15, 23 * 60 + 45);
  const at = hour === undefined ? usual : Number(hour) * 60 + Number(minute);
  const startOn = (day: DayKey) => zonedInstant(day, at, timeZone);
  let day = suggestedDate ?? addDays(toZonedDayKey(meeting.startedAt, timeZone), WEEK);
  if (suggestedDate === undefined) while (startOn(day) <= now.getTime()) day = addDays(day, WEEK);
  const start = startOn(day);
  const iso = (ms: number) => toZonedOffsetIso(new Date(ms), timeZone);
  return {
    title,
    start: iso(start),
    end: iso(start + (durationMin ?? FOLLOW_UP_MIN) * 60_000),
    notes: withSource(notes, { meetingTitle: meeting.title, evidence: meeting.evidence }),
  };
}
