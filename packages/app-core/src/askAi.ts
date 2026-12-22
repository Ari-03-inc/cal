import {
  type AiCompletionResult,
  type AiPrivacyPrefs,
  type AiRunRequest,
  buildQuickEntryPrompt,
  type ModelRef,
  needsAvailability,
  parseQuickEntryIntentOutput,
  quickEntryIntentJsonSchema,
} from "@cal/ai";
import type { CalendarSource, ExternalEvent } from "@cal/calendar-source";
import { addDays, toZonedDayKey, toZonedOffsetIso, zonedInstant } from "@cal/domain";
import {
  type CalSnapshot,
  compileIntents,
  type Intent,
  IntentError,
  type Proposal,
  type ProposedChange,
} from "@cal/intents";
import { useEffect, useRef, useState } from "react";
import type { Actions } from "./actions";
import { activeSet } from "./calendarSets";
import type { DataSource } from "./data";
import { ProposalReusedError, ProposalStaleError } from "./proposals";
import type { AccountSettings, DeviceSettings } from "./settings";

/*
 * Quick Entry's "Ask AI", the same on the Mac and on iOS: the user's words go to a model,
 * its answer becomes a proposal, and nothing is written until the user applies that. Only
 * an explicit Ask AI comes here; Enter never does.
 */

// How far ahead a request may tell the model about the calendar.
const SHARED_DAYS = 7;
// The furthest a plan may reach (see `schedule_plan`), and a day more.
const MAX_DAYS = 91;
const SHARED_EVENTS = 100;

export interface AskAiEnv {
  source: DataSource;
  calendar: Pick<CalendarSource, "access" | "events">;
  actions: Pick<Actions, "applyProposal">;
  account: Pick<AccountSettings, "weekStart" | "workingHours">;
  device: Pick<
    DeviceSettings,
    "hiddenCalendars" | "calendarSets" | "calendarSet" | "freeCalendars"
  >;
  // The IANA zone the user's words are in.
  zone: string;
  now: () => Date;
  newId: () => string;
  ai: {
    run(request: AiRunRequest): Promise<AiCompletionResult>;
    cancel(requestId: string): unknown;
  };
}

async function readSnapshot(source: DataSource): Promise<CalSnapshot> {
  const [tasks, time_blocks, projects, areas, habits, habit_entries, habit_pauses] =
    await Promise.all([
      source.list("tasks"),
      source.list("time_blocks"),
      source.list("projects"),
      source.list("areas"),
      source.list("habits"),
      source.list("habit_entries"),
      source.list("habit_pauses"),
    ]);
  return { tasks, time_blocks, projects, areas, habits, habit_entries, habit_pauses };
}

interface Span {
  start: number;
  end: number;
}

// From now to the end of the last of `days` days.
function daysAhead({ zone, now }: AskAiEnv, days: number): Span {
  const start = now().getTime();
  return { start, end: zonedInstant(addDays(toZonedDayKey(start, zone), days), 0, zone) };
}

/** The events in a span, or undefined when the calendars can't all be read. */
export async function readEvents(
  { calendar, zone }: Pick<AskAiEnv, "calendar" | "zone">,
  { start, end }: Span,
) {
  try {
    if ((await calendar.access()) !== "fullAccess") return undefined;
    return await calendar.events(
      toZonedOffsetIso(new Date(start), zone),
      toZonedOffsetIso(new Date(end), zone),
    );
  } catch {
    return undefined;
  }
}

/** Whether an event takes up time that work can't go in. */
export const takesTime = (event: ExternalEvent, { device }: Pick<AskAiEnv, "device">) =>
  event.busy &&
  !event.allDay &&
  event.myStatus !== "declined" &&
  !device.freeCalendars.includes(event.calendarId);

// The request for the user's words. The calendar is read only if some of it may be shared
// with this one, and calendars the user has hidden are left out altogether.
export async function askAiPrompt(text: string, privacy: AiPrivacyPrefs, env: AskAiEnv) {
  const { source, device, zone, now } = env;
  const shares =
    privacy.includeEventTitles ||
    privacy.includeEventNotes ||
    (privacy.shareAvailability && needsAvailability(text));
  const [projects, habits, read = []] = await Promise.all([
    source.list("projects"),
    source.list("habits"),
    shares ? readEvents(env, daysAhead(env, SHARED_DAYS)) : undefined,
  ]);
  const set = activeSet(device.calendarSets, device.calendarSet, now());
  const events = read.filter(
    ({ calendarId, myStatus }) =>
      myStatus !== "declined" &&
      !device.hiddenCalendars.includes(calendarId) &&
      (!set || set.calendars.includes(calendarId)),
  );
  return buildQuickEntryPrompt({
    text,
    nowIso: toZonedOffsetIso(now(), zone),
    timeZone: zone,
    projects: projects.filter(({ completed_at, canceled_at }) => !completed_at && !canceled_at),
    habits: habits.filter(({ archived_at }) => !archived_at),
    privacy,
    events: events
      .slice(0, SHARED_EVENTS)
      .map((event) => ({ ...event, busy: takesTime(event, env) })),
    freeBusy: events.filter((event) => takesTime(event, env)).slice(0, SHARED_EVENTS),
  });
}

// What `intents` would change right now, worked out on this device.
export async function proposalFor(intents: readonly Intent[], env: AskAiEnv): Promise<Proposal> {
  const { source, account, zone, now, newId } = env;
  const days = intents.map((intent) =>
    intent.kind === "schedule_plan" ? (intent.horizonDays ?? SHARED_DAYS) : SHARED_DAYS,
  );
  const seen = daysAhead(env, Math.min(Math.max(SHARED_DAYS, ...days) + 1, MAX_DAYS));
  const [snapshot, events] = await Promise.all([readSnapshot(source), readEvents(env, seen)]);
  const { start, end } = account.workingHours;
  // `undefined` for calendars that couldn't be read.
  const compile = (known: readonly ExternalEvent[] | undefined) =>
    compileIntents(snapshot, [...intents], {
      now: now(),
      timeZone: zone,
      origin: "app",
      coverage: { level: known ? "full" : "cal_only" },
      externalBusy: (known ?? [])
        .filter((event) => takesTime(event, env))
        .map((event) => ({ start: Date.parse(event.start), end: Date.parse(event.end) })),
      workingHours: Object.fromEntries(
        [1, 2, 3, 4, 5].map((day) => [day, [{ startMin: start, endMin: end }]]),
      ),
      weekStartsOn: account.weekStart,
      newId,
    });
  const proposal = compile(events);
  if (!events) return proposal;
  // A block on a day further off, or in the past: its calendar hasn't been looked at yet.
  const unseen = blockSpans(proposal, snapshot).filter(
    (span) => span.start < seen.start || span.end > seen.end,
  );
  if (unseen.length === 0) return proposal;
  const more = await Promise.all(unseen.map((span) => readEvents(env, span)));
  return compile(
    more.every((read) => read !== undefined) ? [...events, ...more.flat()] : undefined,
  );
}

// When the blocks that `proposal` adds, moves or resizes would be.
const blockSpans = ({ changes }: Proposal, { time_blocks }: CalSnapshot): Span[] =>
  changes.flatMap((change) => {
    if (change.table !== "time_blocks" || change.kind === "remove") return [];
    // An update has only the fields that differ.
    const old = time_blocks.find(({ uuid }) => uuid === change.uuid);
    const { start_at = old?.start_at, end_at = old?.end_at } = change.after;
    return [{ start: Date.parse(String(start_at)), end: Date.parse(String(end_at)) }];
  });

const FIELD_NAMES: Partial<Record<string, string>> = {
  when: "When",
  when_date: "Date",
  deadline: "Deadline",
  estimate_min: "Estimate",
  priority: "Priority",
  project_uuid: "Project",
  area_uuid: "Area",
  tags: "Tags",
  start_at: "Starts",
  end_at: "Ends",
  reminder_at: "Reminder",
  recurrence_rule: "Repeats",
  recurrence_mode: "Repeats from",
  notes: "Notes",
};
const WHENS: Partial<Record<string, string>> = {
  inbox: "Inbox",
  anytime: "Anytime",
  someday: "Someday",
  evening: "Evening",
  date: "On its date",
};
const MODES: Partial<Record<string, string>> = {
  fixed: "its schedule",
  after_completion: "when it was done",
};
// The only fields that hold a date and time. Any other text is shown exactly as it is saved.
const INSTANTS: ReadonlySet<string> = new Set(["start_at", "end_at", "reminder_at"]);

export interface ReviewLine {
  key: string;
  text: string;
  // What else the change sets, in full, e.g. "Date 2026-10-29 · Project Launch".
  details: string;
}

// A proposal as the user reviews it: every change with everything it sets, so nothing a
// model added goes unseen, and what may be wrong with it.
export function reviewProposal(
  { changes, summary }: Proposal,
  names: readonly { uuid: string; title: string }[] = [],
): { changes: ReviewLine[]; warnings: string[] } {
  const made = changes.flatMap((change) =>
    change.kind === "insert" && typeof change.after.title === "string"
      ? [{ uuid: change.uuid, title: change.after.title }]
      : [],
  );
  const said = (field: string, value: string | number | null) => {
    if (value === null) return "none";
    const text = String(value);
    if (field === "when") return WHENS[text] ?? text;
    if (field === "recurrence_mode") return MODES[text] ?? text;
    if (field === "estimate_min") return `${text}m`;
    if (field === "project_uuid" || field === "area_uuid")
      return [...names, ...made].find(({ uuid }) => uuid === value)?.title ?? text;
    return INSTANTS.has(field) ? text.replace("T", " ") : text;
  };
  const details = (change: ProposedChange) => {
    if (change.kind === "remove") return "";
    const { after } = change;
    return Object.entries(after)
      .flatMap(([field, value]) => {
        const name = FIELD_NAMES[field];
        // The date itself says it.
        if (!name || (field === "when" && value === "date" && after.when_date)) return [];
        const text = said(field, value);
        return [field === "when" ? text : `${name} ${text}`];
      })
      .join(" · ");
  };
  const lines = new Set(changes.map((change) => change.summary));
  return {
    changes: changes.map((change) => ({
      key: `${change.table}/${change.uuid}`,
      text: change.summary,
      details: details(change),
    })),
    warnings: changes.length > 0 ? summary.filter((line) => !lines.has(line)) : [],
  };
}

export type AskAiPhase =
  | { kind: "idle" }
  | { kind: "working" }
  | { kind: "proposal"; proposal: Proposal; summary: string; clarification?: string }
  | { kind: "error"; message: string };

// Whether the changes on screen may be made. Not while the model has a question: its changes
// are then a guess, so the user answers in the text and asks again.
export const canApply = (phase: AskAiPhase) =>
  phase.kind === "proposal" && phase.proposal.changes.length > 0 && !phase.clarification;

// The model and effort chosen for a request; without them, the role's defaults.
interface Chosen {
  model?: ModelRef;
  effort?: string;
}
interface Asked extends Chosen {
  text: string;
}

/**
 * One Ask AI at a time, from question to applied changes. Starting another, `cancel`, or
 * the entry going away stops the request, and an answer that still comes is ignored.
 * `describe` puts a failed request in words.
 */
export function useAskAi(env: AskAiEnv, describe: (error: unknown) => string) {
  const [phase, setPhase] = useState<AskAiPhase>({ kind: "idle" });
  const latest = useRef({ env, describe });
  latest.current = { env, describe };
  // The attempt on screen. Replaced synchronously, so a late answer sees it at once.
  const job = useRef<{ requestId?: string; asked?: Asked; answer?: Answer }>({});
  const applying = useRef(false);
  // The proposal whose changes were made. It stays on screen while the entry closes.
  const applied = useRef<Proposal>(undefined);

  const stop = () => {
    const { requestId } = job.current;
    job.current = {};
    if (requestId) void latest.current.env.ai.cancel(requestId);
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: only when the entry goes away.
  useEffect(() => stop, []);

  // Runs one attempt, showing how it ends unless another has taken its place.
  const attempt = async (mine: typeof job.current, work: () => Promise<Answer>) => {
    job.current = mine;
    setPhase({ kind: "working" });
    let next: AskAiPhase | undefined;
    try {
      const answer = await work();
      if (job.current !== mine) return;
      mine.requestId = undefined;
      mine.answer = answer;
      const proposal = await proposalFor(answer.intents, latest.current.env);
      const { summary, clarification } = answer;
      next = { kind: "proposal", proposal, summary, ...(clarification && { clarification }) };
    } catch (error) {
      // The same answer would fail the same way, so trying again asks again.
      if (error instanceof IntentError) mine.answer = undefined;
      mine.requestId = undefined;
      next = {
        kind: "error",
        message:
          error instanceof IntentError
            ? `The answer couldn't be used. ${error.message}`
            : latest.current.describe(error),
      };
    }
    if (job.current === mine) setPhase(next);
  };

  const ask = (asked: Asked, privacy: AiPrivacyPrefs) => {
    stop();
    const { env } = latest.current;
    const requestId = env.newId();
    const mine: typeof job.current = { asked };
    return attempt(mine, async () => {
      const { text, model, effort } = asked;
      const { system, prompt } = await askAiPrompt(text, privacy, env);
      // Cancelled before it was sent: then it isn't.
      if (job.current !== mine) return { summary: "", intents: [] };
      mine.requestId = requestId;
      const result = await env.ai.run({
        requestId,
        role: "fast",
        system,
        prompt,
        schema: quickEntryIntentJsonSchema(),
        ...(model && { model }),
        ...(effort !== undefined && { effort }),
      });
      return parseQuickEntryIntentOutput(result.json);
    });
  };

  return {
    phase,
    ask,
    // Tries again after an error: with the answer there is, if only the user's data changed
    // meanwhile, and otherwise by asking again, with the model chosen by now.
    retry(privacy: AiPrivacyPrefs, { model, effort }: Chosen) {
      const { asked, answer } = job.current;
      if (answer) return attempt({ asked, answer }, async () => answer);
      return asked && ask({ text: asked.text, model, effort }, privacy);
    },
    // Back to editing. Nothing was written.
    cancel() {
      stop();
      setPhase({ kind: "idle" });
    },
    // Makes the changes on screen, as one undo step. Resolves with whether it did.
    async apply(): Promise<boolean> {
      if (phase.kind !== "proposal" || !canApply(phase)) return false;
      const { proposal } = phase;
      if (applying.current || applied.current === proposal) return false;
      applying.current = true;
      const mine = job.current;
      try {
        await latest.current.env.actions.applyProposal(proposal, {
          // The review said so, and the user applied it all the same.
          allowPartialCoverage: proposal.requiresLocalFinalization,
        });
        applied.current = proposal;
        return true;
      } catch (error) {
        const stale = error instanceof ProposalStaleError || error instanceof ProposalReusedError;
        if (job.current === mine)
          setPhase({
            kind: "error",
            message: stale
              ? "Something this would change has been edited meanwhile. Try again to review it afresh."
              : "Couldn't make these changes. Try again.",
          });
        return false;
      } finally {
        applying.current = false;
      }
    },
  };
}

type Answer = ReturnType<typeof parseQuickEntryIntentOutput>;
export type AskAi = ReturnType<typeof useAskAi>;
