import { timestampOf } from "@cal/ai";
import { type ExternalChange, proposalFor, useActions, useCal } from "@cal/app-core";
import {
  compileMeetingTaskIntent,
  type MeetingProposalPayload,
  meetingFollowUpEventDraft,
  readProposalPayload,
} from "@cal/intents";
import { type FormEvent, useContext, useRef, useState } from "react";
import type { MeetingDetail, MeetingProposal, ProposalPatch } from "../../../../shared/meetings";
import { useApp } from "../../lib/app";
import { now } from "../../lib/clock";
import { defaultCalendar, eventWriter } from "../../lib/events";
import { describeError, markApplied, notesActions, spanWhen } from "../../lib/meetingNotes";
import { formatDuration, formatRelativeDay } from "../../lib/time";
import { showToast } from "../../lib/toast";
import { offerUndo } from "../../lib/undo";
import { closeOnEscape, Field, fieldClass, RowButton, SubmitButton } from "../settings/controls";
import { Evidence, Notice, Panel, Transcript } from "./parts";

/*
 * The second panel: what came out of the meeting, each on a card that adds it to Cal. None
 * of it is in Cal before that, and ⌘Z takes it out and offers it again.
 */

const GROUPS = [
  {
    title: "Your action items",
    holds: ({ kind, owner }: MeetingProposal) => kind === "task" && owner === "self",
  },
  {
    title: "Waiting on others",
    holds: ({ kind, owner }: MeetingProposal) => kind === "task" && owner === "other",
  },
  { title: "Follow-up meetings", holds: ({ kind }: MeetingProposal) => kind === "event" },
];

export function FollowUps({ meeting }: { meeting: MeetingDetail }) {
  const [dismissedToo, setDismissedToo] = useState(false);
  const { proposals } = meeting;
  const dismissed = proposals.filter(({ status }) => status === "dismissed").length;
  const shown = dismissedToo ? proposals : proposals.filter(({ status }) => status !== "dismissed");
  return (
    <Panel
      title="Action items and follow-ups"
      controls={
        dismissed > 0 && (
          <button
            type="button"
            aria-expanded={dismissedToo}
            onClick={() => setDismissedToo(!dismissedToo)}
            className="h-6 rounded-md px-2 text-small text-ink-2 hover:bg-hover"
          >
            {dismissedToo ? "Hide dismissed" : `Show ${dismissed} dismissed`}
          </button>
        )
      }
    >
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-3 pt-1 pb-3">
        {GROUPS.map(({ title, holds }) => {
          const cards = shown.filter(holds);
          return (
            cards.length > 0 && (
              <section key={title} aria-label={title}>
                <h4 className="mb-1 text-small font-semibold text-ink-2">{title}</h4>
                <div className="flex flex-col gap-1.5">
                  {cards.map((proposal) => (
                    <Card key={proposal.id} meeting={meeting} proposal={proposal} />
                  ))}
                </div>
              </section>
            )
          );
        })}
        {shown.length === 0 && (
          <Notice>
            {meeting.notes.length === 0
              ? "Action items and follow-up meetings come with the notes."
              : "Nothing to follow up on."}
          </Notice>
        )}
      </div>
    </Panel>
  );
}

function Card({ meeting, proposal }: { meeting: MeetingDetail; proposal: MeetingProposal }) {
  const { zone, today } = useApp();
  const add = useAdding(meeting, proposal);
  const [editing, setEditing] = useState(false);
  const { id, kind, owner, title, status, evidenceSegmentIds } = proposal;
  const payload = readProposalPayload(proposal.payload);
  const pending = status === "pending";
  const { assigneeName, dueDate, estimateMin, notes } = payload;
  const details =
    kind === "event"
      ? // Where the notes name no day or time, this one is Cal's guess.
        [
          `${payload.suggestedDate && payload.suggestedStartTime ? "" : "Suggested: "}${spanWhen(add.draft(), zone, today)}`,
        ]
      : [
          ...(assigneeName ? [assigneeName] : []),
          ...(dueDate ? [`Due ${formatRelativeDay(dueDate, today)}`] : []),
          ...(estimateMin ? [formatDuration(estimateMin)] : []),
        ];
  if (editing && pending)
    return <EditCard proposal={proposal} payload={payload} onClose={() => setEditing(false)} />;
  return (
    <article
      aria-label={title}
      data-proposal={id}
      data-status={status}
      className="rounded-md bg-raised px-2.5 py-2 shadow-[inset_0_0_0_1px_var(--cal-grid)]"
    >
      <div className={`text-body ${pending ? "text-ink" : "text-ink-3"}`}>
        {title}
        <Evidence ids={evidenceSegmentIds} />
      </div>
      {details.length > 0 && (
        <div className="text-small text-ink-2 tnum">{details.join(" · ")}</div>
      )}
      {notes && <p className="text-small whitespace-pre-wrap text-ink-3">{notes}</p>}
      <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
        {status === "applied" && (
          <span role="status" className="text-small text-ink-3">
            Added to Cal
          </span>
        )}
        {status === "dismissed" && (
          <>
            <span className="text-small text-ink-3">Dismissed</span>
            <RowButton
              label={`Restore ${title}`}
              onClick={() => void notesActions.setStatus(id, "pending")}
            >
              Restore
            </RowButton>
          </>
        )}
        {pending && (
          <>
            <RowButton
              disabled={add.busy}
              label={`Add to Cal: ${title}`}
              onClick={() => void add.add(false)}
            >
              Add to Cal
            </RowButton>
            {/* What someone else does takes none of the user's time. */}
            {kind === "task" && owner === "self" && (
              <RowButton
                disabled={add.busy}
                label={`Add & Schedule: ${title}`}
                onClick={() => void add.add(true)}
              >
                Add & Schedule
              </RowButton>
            )}
            <RowButton disabled={add.busy} label={`Edit ${title}`} onClick={() => setEditing(true)}>
              Edit
            </RowButton>
            <RowButton
              disabled={add.busy}
              label={`Dismiss ${title}`}
              onClick={() => void notesActions.setStatus(id, "dismissed")}
            >
              Dismiss
            </RowButton>
          </>
        )}
      </div>
    </article>
  );
}

// Adding a card's to-do or event to Cal, as one undo step that also marks the card.
function useAdding(meeting: MeetingDetail, proposal: MeetingProposal) {
  const { calendars, hidden, refreshEvents, account, device, zone, today } = useApp();
  const { history, source } = useCal();
  const actions = useActions();
  const { starts } = useContext(Transcript);
  const [busy, setBusy] = useState(false);
  // Set at once, so a double click adds one.
  const adding = useRef(false);
  const { id, kind } = proposal;
  const said = proposal.evidenceSegmentIds.flatMap((each) => starts.get(each) ?? []);
  const evidence = said.length > 0 ? timestampOf(Math.min(...said)) : undefined;
  const { title, startedAt } = meeting;
  const draft = () =>
    meetingFollowUpEventDraft(proposal, { title, startedAt, evidence }, zone, now());

  // Each marks the card with `mark`, as part of its step.
  const addEvent = async (mark: ExternalChange) => {
    const calendar = defaultCalendar(calendars, device.defaultCalendar, hidden);
    if (!calendar)
      throw new Error("No calendar accepts new events. Allow calendar access in Settings.");
    const { eventReminder } = account;
    const event = draft();
    await eventWriter(history, refreshEvents).create(
      {
        ...event,
        calendarId: calendar.id,
        allDay: false,
        timeZone: zone,
        ...(eventReminder !== null && { alarms: [eventReminder] }),
      },
      mark,
    );
    return `Added to ${calendar.title}: ${spanWhen(event, zone, today)}`;
  };

  const addTask = async (schedule: boolean, mark: ExternalChange) => {
    const intents = compileMeetingTaskIntent(proposal, { meetingTitle: title, evidence, schedule });
    const plan = await proposalFor(intents, {
      source,
      calendar: window.cal.calendar,
      actions,
      account,
      device,
      zone,
      now,
      newId: () => crypto.randomUUID(),
      ai: window.cal.ai,
    });
    if (plan.requiresLocalFinalization)
      throw new Error(
        "Cal can't see your calendars, so it can't find a free time. Add it instead.",
      );
    await actions.applyProposal(plan, undefined, mark);
    if (!schedule) return "Added to Inbox";
    const block = plan.changes.find(
      (change) => change.kind === "insert" && change.table === "time_blocks",
    );
    if (block?.kind !== "insert") return "Added to Anytime. No free time in the next two weeks.";
    const { start_at, end_at } = block.after;
    return `Scheduled: ${spanWhen({ start: String(start_at), end: String(end_at) }, zone, today)}`;
  };

  return {
    busy,
    draft,
    async add(schedule: boolean) {
      if (adding.current) return;
      adding.current = true;
      setBusy(true);
      try {
        const mark = markApplied(id);
        const done = await (kind === "event" ? addEvent(mark) : addTask(schedule, mark));
        // Found by its mark: something else may have been done by now.
        const step = history.undoIdOf(mark);
        if (step === undefined) showToast(done);
        else offerUndo(history, done, step);
      } catch (error) {
        showToast(describeError(error));
      } finally {
        adding.current = false;
        setBusy(false);
      }
    },
  };
}

function EditCard({
  proposal: { id, kind, owner, title },
  payload,
  onClose,
}: {
  proposal: MeetingProposal;
  payload: MeetingProposalPayload;
  onClose: () => void;
}) {
  const [form, setForm] = useState({
    title,
    notes: payload.notes ?? "",
    assigneeName: payload.assigneeName ?? "",
    day: (kind === "event" ? payload.suggestedDate : payload.dueDate) ?? "",
    time: payload.suggestedStartTime ?? "",
    minutes: String((kind === "event" ? payload.durationMin : payload.estimateMin) ?? ""),
  });
  const [saving, setSaving] = useState(false);
  const field = (name: keyof typeof form) => ({
    value: form[name],
    className: fieldClass,
    onChange: (event: { target: { value: string } }) =>
      setForm({ ...form, [name]: event.target.value }),
  });
  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!form.title.trim() || saving) return;
    setSaving(true);
    const day = form.day || null;
    const minutes = form.minutes ? Number(form.minutes) : null;
    const patch: ProposalPatch = {
      title: form.title.trim(),
      notes: form.notes.trim() || null,
      ...(kind === "event"
        ? { suggestedDate: day, suggestedStartTime: form.time || null, durationMin: minutes }
        : { dueDate: day, estimateMin: minutes }),
      ...(kind === "task" &&
        owner === "other" && { assigneeName: form.assigneeName.trim() || null }),
    };
    if (await notesActions.edit(id, patch)) onClose();
    else setSaving(false);
  };
  return (
    <form
      onSubmit={(event) => void save(event)}
      onKeyDown={closeOnEscape(onClose)}
      aria-label={`Edit ${title}`}
      className="flex flex-col gap-2 rounded-md bg-raised p-2.5 shadow-[inset_0_0_0_1px_var(--cal-grid)]"
    >
      <Field label="Title">
        {/* biome-ignore lint/a11y/noAutofocus: the form opens on a click, to be changed. */}
        <input autoFocus maxLength={300} {...field("title")} />
      </Field>
      <div className="flex gap-2 *:min-w-0 *:flex-1">
        {owner === "other" && (
          <Field label="Who">
            <input maxLength={100} {...field("assigneeName")} />
          </Field>
        )}
        <Field label={kind === "event" ? "Day" : "Due"}>
          <input type="date" {...field("day")} />
        </Field>
        {kind === "event" && (
          <Field label="Time">
            <input type="time" {...field("time")} />
          </Field>
        )}
        <Field label="Minutes">
          <input type="number" min={1} max={1440} step={1} {...field("minutes")} />
        </Field>
      </div>
      <Field label="Notes">
        <textarea
          rows={2}
          maxLength={2000}
          {...field("notes")}
          className={`${fieldClass} h-auto! py-1`}
        />
      </Field>
      <div className="flex justify-end gap-2">
        <RowButton onClick={onClose}>Cancel</RowButton>
        <SubmitButton disabled={!form.title.trim() || saving}>Save</SubmitButton>
      </div>
    </form>
  );
}
