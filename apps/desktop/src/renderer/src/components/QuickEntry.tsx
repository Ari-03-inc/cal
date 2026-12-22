import {
  type AccountSettings,
  canApply,
  type DeviceSettings,
  useActions,
  useAskAi,
  useCal,
  useTable,
} from "@cal/app-core";
import type { DeviceCalendar } from "@cal/calendar-source";
import type { Project } from "@cal/domain";
import { parseQuickEntry, type Token, type TokenKind } from "@cal/nlp";
import {
  AtSign,
  Bell,
  CalendarDays,
  Clock,
  Flag,
  Folder,
  Globe,
  Hash,
  Hourglass,
  Link2,
  MapPin,
  Moon,
  Repeat,
  Zap,
} from "lucide-react";
import { type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { aiErrorMessage, useAiState } from "../lib/ai";
import { useApp } from "../lib/app";
import { now } from "../lib/clock";
import { type Literal, shiftLiterals } from "../lib/entryText";
import {
  defaultCalendar,
  type EntryKind,
  entryInput,
  entryKindKey,
  eventWriter,
} from "../lib/events";
import { showToast } from "../lib/toast";
import { closeOverlay, select } from "../lib/ui";
import { AskAiControls, AskAiResult, AskAiReviewBar, type ModelOverride } from "./AskAi";
import { TokenText } from "./TokenText";
import { Keycaps, Overlay, Segmented } from "./ui";

/*
 * ⇧⌘N: one line of natural language. Recognized parts light up as you type and are
 * listed as chips underneath; Enter creates the to-do (and a block when a time was
 * given) or, in Event mode, the calendar event. The Event | To-do switch (⌘1/⌘2,
 * handled on the whole panel so they work wherever focus is in it) decides; before it's
 * touched, a leading "event " / "task " or the shape of the text does. A click on a
 * highlight or Backspace right after a token keeps that text in the title instead.
 *
 * With AI on, ⌥Enter or Ask AI sends the line to a model instead and shows what it would
 * change, to apply or go back. Enter never does: it always reads the text on this Mac.
 *
 * It runs in two places: as an overlay in the main window, and alone in the capture
 * panel that the global hotkey shows over other apps (CapturePanel). Each passes what
 * it knows about the window and decides what happens around a save.
 */

const TOKEN_ICONS: Partial<Record<TokenKind, typeof Flag>> = {
  when: CalendarDays,
  date_range: CalendarDays,
  time: Clock,
  time_range: Clock,
  all_day: CalendarDays,
  evening: Moon,
  later: CalendarDays,
  deadline: Flag,
  estimate: Hourglass,
  duration: Hourglass,
  priority: Zap,
  list: Folder,
  tag: Hash,
  recurrence: Repeat,
  reminder: Bell,
  alert: Bell,
  timezone: Globe,
  location: MapPin,
  attendee: AtSign,
  url: Link2,
};

// What Quick Entry needs from the window it's in.
export interface EntryEnv {
  projects: readonly Project[];
  calendars: readonly DeviceCalendar[];
  account: AccountSettings;
  device: DeviceSettings;
  // The zone "9am" means: the zone the grid shows, or the primary zone in the panel.
  zone: string;
  refreshEvents: () => Promise<void>;
}

// What a save made: the new to-do's uuid, or the event's id once the calendar gave one.
export type Saved = { kind: "task"; uuid: string } | { kind: "event"; id: string | undefined };

interface QuickEntryProps {
  env: EntryEnv;
  // Wraps the panel's content: the main window's dimmed overlay, or the panel window.
  frame: (props: FrameProps) => ReactNode;
  onClose: () => void;
  // Runs `save`, closing before or after it as the host prefers. `save` rejects with a
  // message for the user when the entry couldn't be written.
  onSubmit: (save: () => Promise<Saved>) => void;
  // The capture panel's: lists open inside it, since its window is only as big as it is.
  contained?: boolean;
  // Where AI connections are managed; Settings > AI in this window by default.
  onManageAi?: () => void;
}

export interface FrameProps {
  children: ReactNode;
  onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
}

// The main window's ⇧⌘N overlay.
export function QuickEntry() {
  const { data, calendars, account, device, zone, refreshEvents } = useApp();
  return (
    <QuickEntryForm
      env={{ projects: data.projects, calendars, account, device, zone, refreshEvents }}
      frame={({ children, onKeyDown }) => (
        <Overlay onClose={closeOverlay} width={640} label="Quick Entry" onKeyDown={onKeyDown}>
          {children}
        </Overlay>
      )}
      onClose={closeOverlay}
      onSubmit={(save) => {
        closeOverlay();
        save().then(
          (saved) => {
            if (saved.kind === "event" && saved.id) select({ kind: "event", id: saved.id });
          },
          (error: unknown) => showToast(error instanceof Error ? error.message : String(error)),
        );
      }}
    />
  );
}

export function QuickEntryForm({
  env,
  frame,
  onClose,
  onSubmit,
  contained = false,
  onManageAi,
}: QuickEntryProps) {
  const { projects, calendars, account, device, zone, refreshEvents } = env;
  const actions = useActions();
  const { history, source } = useCal();
  const areas = useTable("areas").rows;
  const [text, setText] = useState("");
  const [literals, setLiterals] = useState<Literal[]>([]);
  // The switch, once the user has flipped it (⌘1/⌘2 or a click). Until then the parser
  // decides: a leading "event " or "task ", else what the text looks like, else To-do.
  const [chosen, setChosen] = useState<EntryKind | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const writable = calendars.filter((calendar) => calendar.writable);
  const entry = parseQuickEntry(text, {
    now: now(),
    surface: "quick",
    ...(chosen && { kind: chosen }),
    calendars: writable,
    projects,
    literals,
    weekStartsOn: account.weekStart,
    defaultEventMin: account.eventMinutes,
    // "9am" is 9am in the zone the grid shows.
    timeZone: zone,
  });
  const kind: EntryKind = entry.kind;
  const chips = entry.tokens.filter((token) => token.applied && token.kind !== "mode");

  const { state: ai } = useAiState();
  const aiOn = ai?.enabled === true;
  const [override, setOverride] = useState<ModelOverride>({});
  const asking = useAskAi(
    {
      source,
      calendar: window.cal.calendar,
      actions,
      account,
      device,
      zone,
      now,
      newId: () => crypto.randomUUID(),
      ai: window.cal.ai,
    },
    aiErrorMessage,
  );
  const { phase } = asking;
  // Whether this entry is still open; applying may outlast it, and must not close the next.
  const open = useRef(false);
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);
  // The text field keeps the focus throughout, so Enter and Escape always work.
  const askAi = () => {
    input.current?.focus();
    if (!ai || !aiOn || !text.trim() || phase.kind === "working") return;
    void asking.ask({ text: text.trim(), ...override }, ai.preferences.privacy);
  };
  const back = () => {
    asking.cancel();
    input.current?.focus();
  };
  const apply = async () => {
    input.current?.focus();
    if ((await asking.apply()) && open.current) onClose();
  };

  const change = (next: string) => {
    // An answer to other words is no answer to these.
    if (phase.kind !== "idle") asking.cancel();
    setLiterals((current) => shiftLiterals(current, text, next));
    setText(next);
  };
  const unparse = (token: Token) =>
    setLiterals((current) => [...current, { start: token.start, end: token.end }]);

  // Writes the entry; the host decides when to close around it.
  const save = async (): Promise<Saved> => {
    if (entry.kind === "task") return { kind: "task", uuid: await actions.createFromEntry(entry) };
    const calendar =
      writable.find((each) => each.id === entry.calendarId) ??
      defaultCalendar(calendars, device.defaultCalendar);
    if (!calendar) {
      throw new Error("No calendar accepts new events. Allow calendar access in Settings.");
    }
    try {
      const id = await eventWriter(history, refreshEvents).create(
        entryInput(entry, { calendarId: calendar.id, zone, reminder: account.eventReminder }),
      );
      return { kind: "event", id: id ?? undefined };
    } catch (error) {
      throw new Error(`Couldn't save the event: ${error instanceof Error ? error.message : error}`);
    }
  };

  const submit = () => {
    if (entry.title) onSubmit(save);
  };
  // Enter does what the footer says: adds the entry, or applies the changes under review.
  const enter = ({ altKey, repeat }: KeyboardEvent) => {
    if (altKey && aiOn) {
      if (!repeat) askAi();
    } else if (phase.kind === "proposal") {
      // Held down since the question, it isn't an answer to what just appeared.
      if (!repeat) void apply();
    } else if (phase.kind !== "working") submit();
  };

  const placeholder =
    kind === "event"
      ? "New event, e.g. Lunch with Sam tomorrow 1pm for 1h at Blue Bottle"
      : "New to-do, e.g. Call the movers tomorrow 3pm ~30m !fri /launch";

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const pick = entryKindKey(event);
    // Focus on the panel itself, after a click on its blank parts.
    const loose = event.target === event.currentTarget;
    if (event.key === "Escape") {
      if (phase.kind === "idle") onClose();
      else back();
    } else if (event.key === "Enter" && event.altKey && aiOn) enter(event);
    else if (pick === "task" || (pick === "event" && writable.length)) {
      setChosen(pick);
      input.current?.focus();
    } else if (loose && event.key === "Enter") enter(event);
    else if (loose && !event.metaKey && !event.ctrlKey) {
      // Typing goes to the text, never to the window's single-key shortcuts: the
      // field takes focus before the key's character is entered.
      input.current?.focus();
      event.stopPropagation();
      return;
    } else return;
    event.preventDefault();
    event.stopPropagation();
  };

  // Called, not rendered as <frame>: a new component type each render would remount the field.
  return frame({
    onKeyDown,
    children: (
      <>
        <div className="flex h-11 items-center border-b border-grid pr-3">
          <div className="min-w-0 flex-1">
            <TokenText
              inputRef={input}
              autoFocus
              value={text}
              tokens={entry.tokens}
              onChange={change}
              onUnparse={unparse}
              onKeyDown={(event) => {
                if (event.key === "Enter") enter(event);
                else return;
                event.preventDefault();
                event.stopPropagation();
              }}
              placeholder={placeholder}
              label={kind === "event" ? "New event" : "New to-do"}
              className="h-11 px-4 text-title-3"
            />
          </div>
          {writable.length > 0 && (
            <Segmented
              value={kind}
              options={[
                { value: "event", label: "Event", hint: "mod+1" },
                { value: "task", label: "To-do", hint: "mod+2" },
              ]}
              onChange={(next) => {
                setChosen(next);
                // Back to the text, so the next keys type rather than run shortcuts.
                input.current?.focus();
              }}
              label="Kind"
            />
          )}
        </div>
        {phase.kind !== "idle" && (
          <AskAiResult
            phase={phase}
            names={[...projects, ...areas]}
            onCancel={back}
            onRetry={() => {
              input.current?.focus();
              if (ai) void asking.retry(ai.preferences.privacy, override);
            }}
          />
        )}
        <div
          className={`flex min-h-10 flex-wrap items-center gap-1.5 px-4 py-2 ${phase.kind === "idle" ? "" : "hidden"}`}
        >
          {chips.length === 0 &&
            (kind === "event" ? (
              <span className="text-small text-ink-3">
                Try <span className="text-ink-2">tomorrow 1pm</span>,{" "}
                <span className="text-ink-2">12:30-1:30</span>,{" "}
                <span className="text-ink-2">for 1h</span>,{" "}
                <span className="text-ink-2">at Blue Bottle</span>,{" "}
                <span className="text-ink-2">every Monday</span>,{" "}
                <span className="text-ink-2">alert 10m</span>
              </span>
            ) : (
              <span className="text-small text-ink-3">
                Try <span className="text-ink-2">tomorrow</span>,{" "}
                <span className="text-ink-2">tonight</span>,{" "}
                <span className="text-ink-2">!fri</span>, <span className="text-ink-2">~45m</span>,{" "}
                <span className="text-ink-2">p1</span>, <span className="text-ink-2">/project</span>
              </span>
            ))}
          {chips.map((token) => {
            const Icon = TOKEN_ICONS[token.kind] ?? CalendarDays;
            return (
              <span
                key={token.start}
                data-chip={token.kind}
                className={`flex h-6 items-center gap-1 rounded-md bg-hover px-2 text-small font-medium tnum ${
                  token.pending ? "text-ink-3" : "text-ink-2"
                } ${token.confidence === "guess" ? "underline decoration-dotted underline-offset-[3px]" : ""}`}
                title={
                  token.confidence === "guess"
                    ? "A guess; click the text to keep it as is"
                    : undefined
                }
              >
                <Icon size={12} strokeWidth={1.5} absoluteStrokeWidth />
                {token.label}
              </span>
            );
          })}
        </div>
        {phase.kind === "proposal" ? (
          <footer className="flex h-10 items-center gap-2 border-t border-grid px-4 text-caption text-ink-3">
            <AskAiReviewBar
              canApply={canApply(phase)}
              question={phase.clarification !== undefined}
              onApply={() => void apply()}
              onBack={back}
            />
          </footer>
        ) : (
          <footer
            className={`flex gap-4 border-t border-grid px-4 text-caption text-ink-3 ${
              // An open list makes the row as tall as itself.
              aiOn ? "min-h-10 items-start py-2" : "h-8 items-center"
            }`}
          >
            <span className={`flex shrink-0 items-center gap-1 ${aiOn ? "h-6" : ""}`}>
              <Keycaps binding="enter" /> {kind === "event" ? "Add event" : "Add to-do"}
            </span>
            {!aiOn && (
              <span className="flex items-center gap-1">
                <Keycaps binding="escape" /> Cancel
              </span>
            )}
            {/* The AI controls take its room. */}
            {entry.title && !aiOn && (
              <span className="ml-auto truncate text-ink-2">“{entry.title}”</span>
            )}
            {ai && aiOn && (
              <div className="ml-auto flex min-w-0 items-start gap-1.5">
                <AskAiControls
                  state={ai}
                  override={override}
                  onOverride={setOverride}
                  disabled={!text.trim() || phase.kind === "working"}
                  onAsk={askAi}
                  input={input}
                  contained={contained}
                  onManage={onManageAi}
                />
              </div>
            )}
          </footer>
        )}
      </>
    ),
  });
}
