import { ChevronLeft, X } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Meeting, MeetingDetail } from "../../../../shared/meetings";
import type { Account } from "../../lib/account";
import { useApp } from "../../lib/app";
import {
  describeError,
  meetingWhen,
  notesActions,
  useMeeting,
  useMeetings,
  useTranscriptSearch,
} from "../../lib/meetingNotes";
import { showToast } from "../../lib/toast";
import { closeOverlay, ui, useUi } from "../../lib/ui";
import { ConfirmButton, fieldClass } from "../settings/controls";
import { IconButton, Overlay, trapTab } from "../ui";
import { FollowUps } from "./FollowUps";
import { Highlighted, Notice, Panel, Transcript } from "./parts";
import { Summary } from "./Summary";
import { TranscriptPanel } from "./TranscriptPanel";

/*
 * Meeting Notes (⌘K, or an event's button): the recorded and planned meetings, and for one of
 * them its summary and decisions, the action items and follow-ups to add to Cal, the
 * transcript, and the user's own notes. Everything in it is on this Mac.
 */

export function MeetingNotes({ account }: { account: Account }) {
  const { meetingId } = useUi((state) => state.meetingNotes);
  const { value: meetings, failed } = useMeetings();
  // Opened for one meeting, the others stay out of the way until asked for.
  const [listed, setListed] = useState(meetingId === undefined);
  const [chosen, setChosen] = useState(meetingId);
  // The line to show first, for a meeting opened from a search.
  const [line, setLine] = useState<number>();
  const heading = useRef<HTMLHeadingElement>(null);
  const latest = meetings?.find(({ status }) => status !== "planned") ?? meetings?.[0];
  const id = chosen ?? latest?.id;

  // As in HabitsOverview: focus goes back to whatever had it.
  const [opener] = useState(() => document.activeElement);
  useEffect(() => {
    heading.current?.focus();
    return () => {
      if (ui.get().overlay === null && opener instanceof HTMLElement && opener.isConnected)
        opener.focus();
    };
  }, [opener]);

  return (
    <Overlay
      onClose={closeOverlay}
      width={1120}
      // As tall as an overlay gets.
      height={1200}
      label="Meeting Notes"
      onKeyDown={(event) => {
        // ⌘Z takes back what a card added; other keys never reach the calendar behind.
        const undo = (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "z";
        if (!undo) event.stopPropagation();
        // One that only ends an IME composition belongs to the text field.
        if (event.key === "Escape" && !event.nativeEvent.isComposing) closeOverlay();
        else trapTab(event);
      }}
    >
      <div className="flex h-full flex-col">
        <header className="flex shrink-0 items-center gap-2 px-4 pt-3 pb-2">
          {!listed && (
            <button
              type="button"
              onClick={() => setListed(true)}
              className="flex h-6 items-center gap-1 rounded-md pr-2 pl-1 text-small text-ink-2 hover:bg-hover"
            >
              <ChevronLeft size={14} strokeWidth={1.5} absoluteStrokeWidth />
              All Meetings
            </button>
          )}
          <h2
            ref={heading}
            tabIndex={-1}
            className="flex-1 text-title-3 font-semibold text-ink outline-none"
          >
            Meeting Notes
          </h2>
          <IconButton label="Close" onClick={closeOverlay}>
            <X size={16} strokeWidth={1.5} absoluteStrokeWidth />
          </IconButton>
        </header>
        <div className="flex min-h-0 flex-1 gap-3 px-4 pb-4">
          {listed && meetings && meetings.length > 0 && (
            <MeetingList
              meetings={meetings}
              shown={id}
              onChoose={(next, segmentId) => {
                setChosen(next);
                setLine(segmentId);
              }}
            />
          )}
          {failed ? (
            <p role="alert" className="text-body text-danger">
              Cal couldn't read your meetings.
            </p>
          ) : id !== undefined ? (
            <OneMeeting
              // A line found by a search opens its meeting there, even if it was open.
              key={`${id}:${line ?? ""}`}
              id={id}
              line={line}
              account={account}
              onDeleted={() => {
                setChosen(undefined);
                setLine(undefined);
                setListed(true);
              }}
            />
          ) : (
            meetings && (
              <p className="text-body text-ink-3">
                No recorded meetings yet. Join & Transcribe on an event with a call, or Start
                Recording… in ⌘K, makes the first one.
              </p>
            )
          )}
        </div>
      </div>
    </Overlay>
  );
}

const HITS = 50;

// Every meeting, or those a search finds by title and by what was said.
function MeetingList({
  meetings,
  shown,
  onChoose,
}: {
  meetings: readonly Meeting[];
  shown: string | undefined;
  onChoose: (id: string, segmentId?: number) => void;
}) {
  const { zone, today } = useApp();
  const [query, setQuery] = useState("");
  const words = query.trim().toLocaleLowerCase();
  const found = useTranscriptSearch(query);
  const titled = words
    ? meetings.filter(({ title }) => title.toLocaleLowerCase().includes(words))
    : meetings;
  const row = "block w-full rounded-md px-2 py-1.5 text-left hover:bg-hover";
  return (
    <nav
      aria-label="Recorded meetings"
      className="flex w-56 shrink-0 max-[900px]:w-40 flex-col gap-2"
    >
      <input
        type="search"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        placeholder="Search all meetings"
        aria-label="Search all meetings"
        className={`${fieldClass} shrink-0 shadow-[inset_0_0_0_1px_var(--cal-edge)]`}
      />
      <div className="min-h-0 flex-1 overflow-y-auto" data-meeting-list>
        {titled.map((meeting) => (
          <button
            key={meeting.id}
            type="button"
            aria-current={meeting.id === shown || undefined}
            onClick={() => onChoose(meeting.id)}
            className={`${row} ${meeting.id === shown ? "bg-active" : ""}`}
          >
            <span className="block truncate text-body text-ink">
              <Highlighted text={meeting.title} query={query} />
            </span>
            <span className="block truncate text-caption text-ink-3 tnum">
              {meetingWhen(meeting, zone, today)}
            </span>
          </button>
        ))}
        {words && found && found.matches.length > 0 && (
          <>
            <h3 className="px-2 pt-3 pb-1 text-caption font-medium text-ink-3">In transcripts</h3>
            {found.matches.slice(0, HITS).map(({ meetingTitle, segment }) => (
              <button
                key={segment.id}
                type="button"
                data-hit={segment.id}
                onClick={() => onChoose(segment.meetingId, segment.id)}
                className={row}
              >
                <span className="block truncate text-caption text-ink-3">{meetingTitle}</span>
                <span className="line-clamp-2 text-small text-ink">
                  <Highlighted text={segment.text} query={query} />
                </span>
              </button>
            ))}
          </>
        )}
        {words && titled.length === 0 && found?.matches.length === 0 && (
          <Notice>Nothing found</Notice>
        )}
      </div>
    </nav>
  );
}

function OneMeeting({
  id,
  line,
  account,
  onDeleted,
}: {
  id: string;
  line: number | undefined;
  account: Account;
  onDeleted: () => void;
}) {
  const { value: meeting, failed } = useMeeting(id);
  if (failed)
    return (
      <p role="alert" className="text-body text-danger">
        Cal couldn't read this meeting.
      </p>
    );
  if (meeting === undefined) return null;
  if (meeting === null) return <p className="text-body text-ink-3">This meeting was deleted.</p>;
  return <Panels {...{ meeting, line, account, onDeleted }} />;
}

function Panels({
  meeting,
  line,
  account,
  onDeleted,
}: {
  meeting: MeetingDetail;
  line: number | undefined;
  account: Account;
  onDeleted: () => void;
}) {
  const { zone, today } = useApp();
  const { segments } = meeting;
  // `asked` counts, so the same time can be gone to twice.
  const [target, setTarget] = useState(
    line === undefined ? undefined : { segmentId: line, asked: 0 },
  );
  const goTo = useCallback(
    (segmentId: number) => setTarget((last) => ({ segmentId, asked: (last?.asked ?? 0) + 1 })),
    [],
  );
  const transcript = useMemo(
    () => ({ starts: new Map(segments.map(({ id, startMs }) => [id, startMs])), goTo }),
    [segments, goTo],
  );
  const flushPersonal = useRef(async () => true);
  // Set once the meeting is being deleted: there is nothing left to save its notes to.
  const deleting = useRef(false);
  const remove = async () => {
    deleting.current = true;
    try {
      await window.cal.meetings.deleteMeeting(meeting.id);
    } catch (error) {
      deleting.current = false;
      showToast(describeError(error));
      // What was typed meanwhile is still to be saved.
      void flushPersonal.current();
      return;
    }
    onDeleted();
  };
  const live = meeting.status === "recording" || meeting.status === "paused";
  return (
    <Transcript value={transcript}>
      <div className="flex min-w-0 flex-1 flex-col gap-2" data-meeting={meeting.id}>
        <div className="flex shrink-0 items-center gap-3 px-1">
          <div className="min-w-0 flex-1">
            <div className="truncate text-body font-medium text-ink">{meeting.title}</div>
            <div className="truncate text-small text-ink-3 tnum">
              {meetingWhen(meeting, zone, today)}
            </div>
          </div>
          {!live && (
            <div className="flex items-center gap-2">
              <ConfirmButton
                label="Delete"
                confirm={
                  meeting.status === "planned" ? "Delete notes" : "Delete recording and notes"
                }
                of={meeting.title}
                onConfirm={() => void remove()}
              />
            </div>
          )}
        </div>
        <div className="grid min-h-0 flex-1 grid-cols-2 gap-3">
          <Column rows="minmax(0,1.1fr) minmax(0,1fr)">
            <Summary
              meeting={meeting}
              account={account}
              beforeMaking={() => flushPersonal.current()}
            />
            <FollowUps meeting={meeting} />
          </Column>
          <Column rows="minmax(0,2fr) minmax(0,1fr)">
            <TranscriptPanel meeting={meeting} target={target} />
            <PersonalNotes meeting={meeting} flush={flushPersonal} deleting={deleting} />
          </Column>
        </div>
      </div>
    </Transcript>
  );
}

const Column = ({ rows, children }: { rows: string; children: ReactNode }) => (
  <div className="grid min-h-0 min-w-0 gap-3" style={{ gridTemplateRows: rows }}>
    {children}
  </div>
);

const SAVE_MS = 600;

/**
 * What the user wrote before or during the meeting. Saved a moment after typing stops, on
 * leaving the field, and on closing this or the window, unless the meeting is being deleted.
 * `flush` saves at once; it gives whether all is saved.
 */
function PersonalNotes({
  meeting: { id, personalNotes },
  flush,
  deleting,
}: {
  meeting: MeetingDetail;
  flush: { current: () => Promise<boolean> };
  deleting: { readonly current: boolean };
}) {
  const [text, setText] = useState(personalNotes);
  const written = useRef(personalNotes);
  const saved = useRef(personalNotes);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const save = useCallback(async () => {
    clearTimeout(timer.current);
    const next = written.current;
    if (next === saved.current) return true;
    if (deleting.current) return false;
    const before = saved.current;
    saved.current = next;
    const done = await notesActions.savePersonal(id, next);
    // Tried again with the next change, on blur, or before notes are made.
    if (!done && saved.current === next) saved.current = before;
    return done;
  }, [id, deleting]);
  useEffect(() => {
    flush.current = save;
    const stopClosing = window.cal.onClosing(async () => void (await save()));
    return () => {
      stopClosing();
      void save();
    };
  }, [flush, save]);
  return (
    <Panel title="Your notes">
      <textarea
        aria-label="Your notes"
        value={text}
        onChange={(event) => {
          setText(event.target.value);
          written.current = event.target.value;
          clearTimeout(timer.current);
          timer.current = setTimeout(() => void save(), SAVE_MS);
        }}
        onBlur={() => void save()}
        placeholder="An agenda, or anything to remember. Notes made with AI take these into account."
        className="m-1 min-h-0 flex-1 resize-none rounded-md bg-transparent p-2 text-body text-ink outline-none placeholder:text-ink-3 focus-visible:shadow-[inset_0_0_0_2px_var(--cal-accent)]"
      />
    </Panel>
  );
}
