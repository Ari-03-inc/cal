import { type Command, useActions, useCommands, useHistory, useSettings } from "@cal/app-core";
import { addDays, fromDayKey, isOpen, toDayKey, toOffsetIso } from "@cal/domain";
import { useRef } from "react";
import { type AuthState, CAPTURE_COMMAND } from "../../shared/api";
import { isActive } from "../../shared/meetings";
import type { AppState } from "./lib/app";
import { setName } from "./lib/calendarSets";
import { closeCard, openCard } from "./lib/card";
import { now } from "./lib/clock";
import {
  closeEditor,
  defaultCalendar,
  deleteWithUndo,
  editorStore,
  eventWriter,
  nextFreeSlot,
  openCreate,
  openEdit,
  spanFor,
} from "./lib/events";
import { activeHabits } from "./lib/habits";
import {
  areaForNewProject,
  newTaskIn,
  nextBlock,
  SMART_LISTS,
  SMART_TITLES,
  tasksIn,
} from "./lib/lists";
import {
  canControl,
  joinAndTranscribe,
  joinCall,
  meetingsActions,
  meetingsState,
} from "./lib/meetings";
import { PANES } from "./lib/panes";
import { revealBlock } from "./lib/reveal";
import {
  closeOverlay,
  goToday,
  type ListId,
  moveView,
  moveWeek,
  openHabitsOverview,
  openMeetingNotes,
  openPauseHabits,
  openRecordSetup,
  openSettings,
  openZonePicker,
  select,
  showAgenda,
  showDays,
  showList,
  showMonth,
  showYear,
  toggleOverlay,
  togglePane,
  ui,
} from "./lib/ui";
import { redoStep, undoStep } from "./lib/undo";
import { zonedDayKey } from "./lib/zones";

/*
 * Every command the window offers, registered once. ⌘K, the `?` sheet, the menu bar
 * and key presses all go through this list, so a shortcut is never defined twice.
 * Commands read the UI store and the latest data at run time rather than re-registering
 * on every change.
 */

const NUDGE = 15;

export function useAppCommands(app: AppState, auth: AuthState, requestAccess: () => void) {
  const actions = useActions();
  const { history } = useHistory();
  const { device, setAccount, setDevice } = useSettings();
  const latest = useRef(app);
  latest.current = app;

  useCommands(() => {
    const selectedTask = () => {
      const { selection } = ui.get();
      if (selection?.kind !== "task") return undefined;
      return latest.current.data.tasks.find((task) => task.uuid === selection.uuid);
    };
    const selectedBlock = () => {
      const { selection } = ui.get();
      if (selection?.kind !== "block") return undefined;
      return latest.current.data.blocks.find((block) => block.uuid === selection.uuid);
    };
    const hasTask = () => ui.get().selection?.kind === "task" && !ui.get().editing;
    const hasBlock = () => ui.get().selection?.kind === "block";
    const selectedEvent = () => {
      const { selection } = ui.get();
      if (selection?.kind !== "event") return undefined;
      return latest.current.events.find((event) => event.id === selection.id);
    };
    // The agenda's own ↑ and ↓ walk its rows (AgendaView); a selected to-do keeps them.
    const agendaArrows = () =>
      ui.get().view.kind === "agenda" && ui.get().selection?.kind !== "task";
    const hasEvent = () => ui.get().selection?.kind === "event" && !editorStore.get().editor;
    const writer = () => eventWriter(history, latest.current.refreshEvents);

    const listTime = () => {
      const { today, gridToday, zone } = latest.current;
      return { today, gridToday, zone, now: now() };
    };

    // Moves the task selection within the visible list; with nothing selected, picks an end.
    const step = (direction: 1 | -1) => {
      const { list, selection, tasks } = ui.get();
      if (!tasks) return;
      const rows = tasksIn(list, latest.current.data, listTime());
      if (rows.length === 0) return;
      const selectedUuid = selection?.kind === "task" ? selection.uuid : null;
      const index = rows.findIndex((task) => task.uuid === selectedUuid);
      const next =
        index === -1
          ? direction === 1
            ? 0
            : rows.length - 1
          : Math.min(rows.length - 1, Math.max(0, index + direction));
      const task = rows[next];
      if (task) select({ kind: "task", uuid: task.uuid });
    };

    // Shows a just-made project or area with its sidebar row open for a title; Escape or
    // an empty title discards it and goes back to `back`.
    const nameNew = (list: `project:${string}` | `area:${string}`, uuid: string, back: ListId) => {
      showList(list);
      ui.set({ sidebar: true, renaming: { uuid, back } });
    };

    const nudgeBlock = (minutes: number, resize: boolean) => {
      const block = selectedBlock();
      if (!block) return;
      const start = new Date(Date.parse(block.start_at) + (resize ? 0 : minutes * 60_000));
      const end = new Date(Date.parse(block.end_at) + minutes * 60_000);
      if (end.getTime() - start.getTime() < NUDGE * 60_000) return;
      void actions.moveBlock(block.uuid, start, end);
    };

    const views: Command[] = [
      {
        id: "view.days.1",
        title: "Day",
        group: "View",
        keys: ["1", "d"],
        aliases: ["1 day"],
        run: () => showDays(1, latest.current.today),
      },
      ...[2, 3, 4, 5, 6, 8, 9].map(
        (count): Command => ({
          id: `view.days.${count}`,
          title: `Show ${count} days`,
          group: "View",
          keys: [String(count)],
          aliases: [String(count)],
          run: () => showDays(count, latest.current.today),
        }),
      ),
      {
        id: "view.days.7",
        title: "Week",
        group: "View",
        keys: ["0", "w"],
        aliases: ["7 days"],
        run: () => showDays(7, latest.current.today),
      },
      {
        id: "view.month",
        title: "Month",
        group: "View",
        keys: ["m"],
        run: () => showMonth(latest.current.today),
      },
      {
        id: "view.year",
        title: "Year",
        group: "View",
        keys: ["y"],
        run: () => showYear(latest.current.gridToday),
      },
      {
        id: "view.agenda",
        title: "Agenda",
        group: "View",
        keys: ["a"],
        aliases: ["list", "schedule", "day by day"],
        run: () => showAgenda(latest.current.gridToday),
      },
      ...Array.from({ length: 22 }, (_, index) => index + 10).map(
        (count): Command => ({
          id: `view.days.${count}`,
          title: `Show ${count} days`,
          group: "View",
          aliases: [String(count)],
          run: () => showDays(count, latest.current.today),
        }),
      ),
      {
        id: "view.sidebar",
        title: "Toggle Sidebar",
        group: "View",
        keys: ["mod+\\"],
        run: () => togglePane("sidebar"),
      },
      {
        id: "view.tasks",
        title: "Toggle To-Do List",
        group: "View",
        keys: ["mod+/"],
        aliases: ["tasks", "pane"],
        run: () => togglePane("tasks"),
      },
      {
        id: "view.paneWidths",
        title: "Reset Pane Widths",
        group: "View",
        aliases: ["sidebar width", "to-do list width", "resize panes"],
        run: () => {
          for (const pane of Object.values(PANES)) setDevice(pane.setting, pane.initial);
        },
      },
      {
        id: "view.miniMonth",
        title: "Toggle Mini Month",
        group: "View",
        aliases: ["calendar", "date picker", "sidebar month"],
        run: () => {
          const show = !latest.current.device.showMiniMonth;
          setDevice("showMiniMonth", show);
          if (show) ui.set({ sidebar: true });
        },
      },
      {
        id: "view.calendarList",
        title: "Toggle Calendar List",
        group: "View",
        aliases: ["calendars", "show calendars", "hide calendars"],
        run: () => {
          const show = !latest.current.device.showCalendarList;
          setDevice("showCalendarList", show);
          if (show) ui.set({ sidebar: true });
        },
      },
      {
        id: "view.weekends",
        title: "Toggle Weekends",
        group: "View",
        keys: ["mod+shift+e"],
        aliases: ["hide weekends", "show weekends", "saturday", "sunday"],
        run: () => void setAccount("showWeekends", !latest.current.account.showWeekends),
      },
      {
        id: "view.declined",
        title: "Toggle Declined Events",
        group: "View",
        keys: ["mod+shift+d"],
        aliases: ["hide declined", "show declined"],
        run: () => void setAccount("showDeclined", !latest.current.account.showDeclined),
      },
      {
        id: "view.workload",
        title: "Toggle Workload Bar",
        group: "View",
        aliases: ["capacity", "meetings", "planned", "busy"],
        run: () => setDevice("workloadBar", !latest.current.device.workloadBar),
      },
      {
        id: "zone.add",
        title: "Add Time Zone…",
        group: "View",
        when: "Fewer than 3 time zones are shown",
        aliases: ["timezone", "time zone column", "world clock"],
        enabled: () => latest.current.account.timeZones.length < 3,
        run: () => openZonePicker({ kind: "add" }),
      },
      {
        id: "zone.travel",
        title: "Travel to Time Zone…",
        group: "View",
        keys: ["z"],
        aliases: ["time travel", "timezone", "view in zone"],
        run: () => {
          if (ui.get().travelZone) ui.set({ travelZone: null });
          else openZonePicker({ kind: "travel" });
        },
      },
      {
        id: "zone.exit",
        title: "Stop Travelling",
        group: "View",
        when: "Travelling to another time zone",
        keys: ["escape"],
        aliases: ["return to my time zone"],
        enabled: () => ui.get().travelZone !== null && ui.get().overlay === null,
        run: () => ui.set({ travelZone: null }),
      },
    ];

    const navigate: Command[] = [
      {
        id: "nav.next",
        title: "Next",
        group: "Navigate",
        when: "No to-do is open",
        keys: ["arrowright"],
        aliases: ["forward"],
        enabled: () => !ui.get().editing,
        run: () => moveView(1),
      },
      {
        id: "nav.prev",
        title: "Previous",
        group: "Navigate",
        when: "No to-do is open",
        keys: ["arrowleft"],
        aliases: ["back"],
        enabled: () => !ui.get().editing,
        run: () => moveView(-1),
      },
      {
        id: "nav.nextWeek",
        title: "Next Week",
        group: "Navigate",
        keys: ["j"],
        run: () => moveWeek(1),
      },
      {
        id: "nav.prevWeek",
        title: "Previous Week",
        group: "Navigate",
        keys: ["k"],
        run: () => moveWeek(-1),
      },
      {
        id: "nav.today",
        title: "Today",
        group: "Navigate",
        keys: ["t"],
        aliases: ["now"],
        // The grid's today, which can differ from the Mac's in another zone.
        run: () =>
          goToday(latest.current.gridToday, latest.current.account.todayKey === "left-align"),
      },
      {
        id: "nav.todayLeft",
        title: "Today, Left-Aligned",
        group: "Navigate",
        keys: ["alt+t"],
        aliases: ["start from today"],
        run: () => goToday(latest.current.gridToday, true),
      },
      ...SMART_LISTS.map(
        (list, index): Command => ({
          id: `list.${list}`,
          title: `Go to ${SMART_TITLES[list]}`,
          group: "Navigate",
          keys: [`mod+${index + 1}`],
          aliases: [list],
          run: () => showList(list),
        }),
      ),
    ];

    const todo: Command[] = [
      {
        id: "task.new",
        title: "New To-Do",
        group: "To-Do",
        keys: ["mod+n"],
        aliases: ["add", "create task"],
        run: () => {
          const { list } = ui.get();
          const { today } = latest.current;
          // Opens as a card with the title focused, read as Quick Entry text ("Call the
          // movers tomorrow 3pm"); left untitled, it's removed on close.
          void actions
            .createTask({ title: "", ...newTaskIn(list, today) })
            .then((uuid) => openCard({ uuid, title: "", notes: undefined }, true));
        },
      },
      {
        id: "project.new",
        title: "New Project",
        group: "To-Do",
        keys: ["mod+alt+n"],
        aliases: ["create project", "add project", "list"],
        run: () => {
          const { list } = ui.get();
          const area = areaForNewProject(list, latest.current.data.projects);
          void actions
            .createProject({ title: "", ...(area && { area_uuid: area }) })
            .then((uuid) => nameNew(`project:${uuid}`, uuid, list));
        },
      },
      {
        id: "area.new",
        title: "New Area",
        group: "To-Do",
        aliases: ["create area", "add area"],
        run: () => {
          const { list } = ui.get();
          void actions
            .createArea({ title: "" })
            .then((uuid) => nameNew(`area:${uuid}`, uuid, list));
        },
      },
      {
        id: "habit.new",
        title: "New Habit…",
        group: "To-Do",
        aliases: ["create habit", "add habit", "routine"],
        run: () => ui.set({ overlay: "newHabit" }),
      },
      {
        id: "habit.overview",
        title: "Habits Overview",
        group: "To-Do",
        aliases: ["habit history", "heatmap", "ledger", "streaks"],
        run: () => openHabitsOverview(),
      },
      {
        id: "habit.pause",
        title: "Pause Habits…",
        group: "To-Do",
        aliases: ["break", "rest", "time off", "away", "vacation", "sick"],
        run: () => openPauseHabits(),
      },
      {
        id: "habit.resume",
        title: "Resume Habits",
        group: "To-Do",
        enabled: () => {
          const { habitToday, data } = latest.current;
          return activeHabits(data.habits).some((habit) => data.logFor(habit).isPaused(habitToday));
        },
        run: () => void actions.resumeHabits(latest.current.habitToday),
      },
      {
        id: "task.quickEntry",
        title: "Quick Entry",
        group: "To-Do",
        keys: ["mod+shift+n"],
        aliases: ["natural language"],
        run: () => toggleOverlay("quickEntry"),
      },
      {
        // Main registers its keys system-wide (main/capture.ts).
        id: CAPTURE_COMMAND,
        title: "Quick Entry from Any App",
        group: "To-Do",
        when: "Works in every app",
        keys: ["mod+ctrl+n"],
        aliases: ["global", "capture", "anywhere", "hotkey"],
        run: () => void window.cal.capture.open(),
      },
      {
        id: "task.complete",
        title: "Complete",
        group: "To-Do",
        when: "A to-do or block is selected",
        keys: [" ", "mod+."],
        aliases: ["mark done", "check"],
        enabled: () => hasTask() || hasBlock(),
        run: () => {
          const task = selectedTask();
          if (task) {
            void actions.setTaskDone(task.uuid, isOpen(task));
            return;
          }
          const block = selectedBlock();
          if (block) void actions.setBlockDone(block, block.done_at === undefined);
        },
      },
      {
        id: "task.edit",
        title: "Open To-Do",
        group: "To-Do",
        when: "A to-do is selected",
        keys: ["enter"],
        aliases: ["edit", "rename", "notes", "details", "tags", "deadline", "estimate"],
        enabled: hasTask,
        run: () => {
          const task = selectedTask();
          if (task) openCard(task);
        },
      },
      {
        id: "task.close",
        title: "Close To-Do",
        group: "To-Do",
        when: "A to-do is open",
        keys: ["mod+enter"],
        aliases: ["done editing", "save"],
        enabled: () => ui.get().editing !== null,
        run: closeCard,
      },
      {
        id: "task.when",
        title: "When…",
        group: "To-Do",
        when: "A to-do is selected",
        keys: ["mod+s"],
        aliases: ["schedule", "date"],
        // Also from an open card, where it opens the card's When chip.
        enabled: () => ui.get().selection?.kind === "task",
        run: () => toggleOverlay("when"),
      },
      {
        id: "task.move",
        title: "Move…",
        group: "To-Do",
        when: "A to-do is selected",
        keys: ["mod+shift+m"],
        aliases: ["project", "area", "list"],
        enabled: hasTask,
        run: () => {
          ui.set({ tasks: true });
          toggleOverlay("move");
        },
      },
      {
        id: "task.inbox",
        title: "Move to Inbox",
        group: "To-Do",
        when: "A to-do is selected",
        enabled: hasTask,
        run: () => {
          const task = selectedTask();
          if (task) void actions.setWhen(task.uuid, "inbox");
        },
      },
      {
        id: "task.today",
        title: "Move to Today",
        group: "To-Do",
        when: "A to-do is selected",
        keys: ["mod+t"],
        enabled: hasTask,
        run: () => {
          const task = selectedTask();
          if (task) void actions.setWhen(task.uuid, "date", latest.current.today);
        },
      },
      {
        id: "task.evening",
        title: "Move to This Evening",
        group: "To-Do",
        when: "A to-do is selected",
        keys: ["mod+e"],
        enabled: hasTask,
        run: () => {
          const task = selectedTask();
          if (task) void actions.setWhen(task.uuid, "evening", latest.current.today);
        },
      },
      {
        id: "task.tomorrow",
        title: "Move to Tomorrow",
        group: "To-Do",
        when: "A to-do is selected",
        enabled: hasTask,
        run: () => {
          const task = selectedTask();
          if (task) void actions.setWhen(task.uuid, "date", addDays(latest.current.today, 1));
        },
      },
      {
        id: "task.anytime",
        title: "Move to Anytime",
        group: "To-Do",
        when: "A to-do is selected",
        keys: ["mod+r"],
        enabled: hasTask,
        run: () => {
          const task = selectedTask();
          if (task) void actions.setWhen(task.uuid, "anytime");
        },
      },
      {
        id: "task.someday",
        title: "Move to Someday",
        group: "To-Do",
        when: "A to-do is selected",
        keys: ["mod+o"],
        enabled: hasTask,
        run: () => {
          const task = selectedTask();
          if (task) void actions.setWhen(task.uuid, "someday");
        },
      },
      {
        id: "task.schedule",
        title: "Schedule in Next Free Slot",
        group: "To-Do",
        when: "A to-do is selected",
        keys: ["x"],
        aliases: ["time block", "find time"],
        enabled: hasTask,
        run: () => {
          const task = selectedTask();
          if (!task) return;
          // Today's events are fetched here: the view may be showing another week, and
          // anything overlapping today counts, including a meeting that began yesterday.
          const today = toDayKey(now());
          void window.cal.calendar
            .events(toOffsetIso(fromDayKey(today)), toOffsetIso(fromDayKey(addDays(today, 1))))
            .catch(() => [])
            .then((events) =>
              actions.scheduleNext(
                task.uuid,
                events
                  .filter(
                    (event) =>
                      event.busy &&
                      !event.allDay &&
                      !latest.current.device.freeCalendars.includes(event.calendarId),
                  )
                  .map((event) => ({ start: new Date(event.start), end: new Date(event.end) })),
              ),
            );
        },
      },
      {
        id: "task.reveal",
        title: "Show in Calendar",
        group: "To-Do",
        when: "A scheduled to-do is selected",
        aliases: ["find block", "go to block", "when is it scheduled"],
        enabled: () => {
          const task = selectedTask();
          return (
            task !== undefined && nextBlock(task, latest.current.data.blocks, now()) !== undefined
          );
        },
        run: () => {
          const task = selectedTask();
          const block = task && nextBlock(task, latest.current.data.blocks, now());
          if (block) revealBlock(block, latest.current.zone, latest.current.days);
        },
      },
      {
        id: "task.delete",
        title: "Delete To-Do",
        group: "To-Do",
        when: "A to-do is selected",
        keys: ["mod+backspace"],
        enabled: hasTask,
        run: () => {
          const task = selectedTask();
          if (!task) return;
          select(null);
          void actions.deleteTask(task.uuid);
        },
      },
      {
        id: "task.up",
        title: "Previous To-Do",
        group: "To-Do",
        when: "The to-do list is showing",
        keys: ["arrowup"],
        enabled: () => !hasBlock() && !agendaArrows() && !ui.get().editing && ui.get().tasks,
        run: () => step(-1),
      },
      {
        id: "task.down",
        title: "Next To-Do",
        group: "To-Do",
        when: "The to-do list is showing",
        keys: ["arrowdown"],
        enabled: () => !hasBlock() && !agendaArrows() && !ui.get().editing && ui.get().tasks,
        run: () => step(1),
      },
    ];

    const calendar: Command[] = [
      {
        id: "event.new",
        title: "New Event",
        group: "Calendar",
        keys: ["c"],
        aliases: ["create event", "add event", "meeting"],
        run: async () => {
          // The days around now are fetched here: the view may be showing another week,
          // and a meeting that began yesterday still counts.
          const from = now();
          const today = toDayKey(from);
          const before = editorStore.get();
          const events = await window.cal.calendar
            .events(
              toOffsetIso(fromDayKey(addDays(today, -1))),
              toOffsetIso(fromDayKey(addDays(today, 3))),
            )
            .catch(() => latest.current.events);
          // Any draft opened, edited or closed meanwhile (a drag on the grid) wins.
          if (editorStore.get() !== before) return;
          const { calendars, hidden, device, account, data, gridToday, zone } = latest.current;
          const calendar = defaultCalendar(calendars, device.defaultCalendar, hidden);
          const busy = [
            ...events.filter(
              (event) =>
                event.busy && !event.allDay && !device.freeCalendars.includes(event.calendarId),
            ),
            ...data.blocks.map((block) => ({ start: block.start_at, end: block.end_at })),
          ].map((span) => ({ start: new Date(span.start), end: new Date(span.end) }));
          const slot = nextFreeSlot(from, account.eventMinutes, busy);
          closeOverlay();
          // The slot's day in the grid's zone: while travelling, it may be "tomorrow" here.
          if (!latest.current.days.includes(zonedDayKey(slot.start, zone))) goToday(gridToday);
          select(null);
          openCreate(slot, {
            calendarId: calendar?.id ?? "",
            timeZone: zone,
            reminder: account.eventReminder,
            canCreateEvents: calendar !== undefined,
          });
        },
      },
      {
        id: "event.edit",
        title: "Edit Event",
        group: "Calendar",
        when: "An event is selected",
        keys: ["enter", "e"],
        aliases: ["open event"],
        enabled: hasEvent,
        run: () => {
          const event = selectedEvent();
          if (event) openEdit(event, latest.current.zone);
        },
      },
      {
        id: "event.join",
        title: "Join Call",
        group: "Calendar",
        when: "The selected event's call, or the next one",
        keys: ["mod+j"],
        aliases: ["zoom", "google meet", "teams", "video", "meeting"],
        run: () => joinCall(latest.current.events, latest.current.upcoming),
      },
      {
        id: "meeting.join",
        title: "Join & Transcribe",
        group: "Calendar",
        when: "The selected event's call, or the next one",
        keys: ["mod+shift+j"],
        aliases: ["record call", "transcript", "meeting notes", "zoom", "teams"],
        run: () => joinAndTranscribe(latest.current.events, latest.current.upcoming),
      },
      {
        id: "meeting.record",
        title: "Start Recording…",
        group: "Calendar",
        when: "Nothing is being recorded",
        aliases: ["record meeting", "transcribe", "audio", "microphone"],
        enabled: () => {
          const recording = meetingsState()?.recording;
          return !recording || !isActive(recording);
        },
        run: () => openRecordSetup(),
      },
      {
        id: "meeting.notes",
        title: "Meeting Notes",
        group: "Calendar",
        when: "Recorded meetings, their transcripts and notes",
        aliases: ["transcripts", "recordings", "summary", "action items", "minutes"],
        run: () => openMeetingNotes(),
      },
      {
        id: "meeting.pause",
        title: "Pause / Resume Recording",
        group: "Calendar",
        when: "A meeting is being recorded",
        enabled: canControl,
        run: () => void meetingsActions.togglePaused(),
      },
      {
        id: "meeting.mute",
        title: "Mute / Unmute My Recording",
        group: "Calendar",
        when: "A meeting is being recorded",
        aliases: ["microphone"],
        enabled: canControl,
        run: () => void meetingsActions.toggleMuted(),
      },
      {
        id: "meeting.stop",
        title: "Stop Recording",
        group: "Calendar",
        when: "A meeting is being recorded",
        aliases: ["end recording", "finish"],
        enabled: canControl,
        run: () => void meetingsActions.stop(),
      },
      {
        id: "event.delete",
        title: "Delete Event",
        group: "Calendar",
        when: "An event is selected",
        keys: ["backspace", "delete", "mod+backspace"],
        aliases: ["remove event"],
        enabled: hasEvent,
        run: () => {
          const event = selectedEvent();
          if (!event) return;
          const calendar = latest.current.calendars.find((each) => each.id === event.calendarId);
          if (!calendar?.writable) return;
          void spanFor(event, "Delete repeating event").then((span) => {
            if (!span) return;
            select(null);
            closeEditor();
            return deleteWithUndo(event, span, writer(), history);
          });
        },
      },
      {
        id: "block.delete",
        title: "Remove from Calendar",
        group: "Calendar",
        when: "A block is selected",
        keys: ["backspace", "delete"],
        aliases: ["delete block"],
        enabled: hasBlock,
        run: () => {
          const block = selectedBlock();
          if (!block) return;
          select(null);
          void actions.deleteBlock(block.uuid);
        },
      },
      {
        id: "block.session",
        title: "Done for This Session",
        group: "Calendar",
        when: "A block is selected",
        aliases: ["block done"],
        enabled: hasBlock,
        run: () => {
          const block = selectedBlock();
          if (block) void actions.setBlockDone(block, block.done_at === undefined, true);
        },
      },
      {
        id: "block.earlier",
        title: "Move Block Earlier",
        group: "Calendar",
        when: "A block is selected",
        keys: ["arrowup"],
        enabled: () => hasBlock() && !agendaArrows(),
        run: () => nudgeBlock(-NUDGE, false),
      },
      {
        id: "block.later",
        title: "Move Block Later",
        group: "Calendar",
        when: "A block is selected",
        keys: ["arrowdown"],
        enabled: () => hasBlock() && !agendaArrows(),
        run: () => nudgeBlock(NUDGE, false),
      },
      {
        id: "block.shorter",
        title: "Shorten Block",
        group: "Calendar",
        when: "A block is selected",
        keys: ["shift+arrowup"],
        enabled: hasBlock,
        run: () => nudgeBlock(-NUDGE, true),
      },
      {
        id: "block.longer",
        title: "Lengthen Block",
        group: "Calendar",
        when: "A block is selected",
        keys: ["shift+arrowdown"],
        enabled: hasBlock,
        run: () => nudgeBlock(NUDGE, true),
      },
      {
        id: "calendar.access",
        title: "Allow Calendar Access…",
        group: "Calendar",
        run: requestAccess,
      },
      {
        id: "select.clear",
        title: "Deselect",
        group: "Calendar",
        when: "Something is selected",
        keys: ["escape"],
        enabled: () => ui.get().selection !== null || ui.get().editing !== null,
        run: () => select(null),
      },
    ];

    // ⌃1–9 by position, as listed in Settings; the registry re-lists on a settings change.
    const sets: Command[] = [
      {
        id: "set.auto",
        title: "Calendar Set: Automatic",
        group: "Calendar",
        when: "There are calendar sets",
        aliases: ["calendar set", "schedule"],
        enabled: () => latest.current.device.calendarSets.length > 0,
        run: () => setDevice("calendarSet", "auto"),
      },
      {
        id: "set.all",
        title: "Calendar Set: All Calendars",
        group: "Calendar",
        when: "There are calendar sets",
        keys: ["ctrl+0"],
        aliases: ["calendar set", "show everything"],
        enabled: () => latest.current.device.calendarSets.length > 0,
        run: () => setDevice("calendarSet", "all"),
      },
      ...Array.from({ length: 9 }, (_, index): Command => {
        const set = device.calendarSets[index];
        return {
          id: `set.${index + 1}`,
          title: set ? `Calendar Set: ${setName(set)}` : `Calendar Set ${index + 1}`,
          group: "Calendar",
          when: "The calendar set exists",
          keys: [`ctrl+${index + 1}`],
          aliases: ["calendar set", "switch calendars"],
          enabled: () => latest.current.device.calendarSets[index] !== undefined,
          run: () => {
            const set = latest.current.device.calendarSets[index];
            if (set) setDevice("calendarSet", set.id);
          },
        };
      }),
    ];

    const general: Command[] = [
      {
        id: "palette.open",
        title: "Command Menu",
        group: "General",
        keys: ["mod+k"],
        aliases: ["search", "actions"],
        run: () => toggleOverlay("palette"),
      },
      {
        id: "help.shortcuts",
        title: "Keyboard Shortcuts",
        group: "General",
        keys: ["?"],
        aliases: ["help", "keys"],
        run: () => toggleOverlay("shortcuts"),
      },
      {
        id: "help.welcome",
        title: "Welcome to Cal",
        group: "General",
        aliases: ["tour", "walkthrough", "getting started", "onboarding", "guide", "help"],
        run: () => toggleOverlay("welcome"),
      },
      {
        id: "settings.open",
        title: "Settings…",
        group: "General",
        keys: ["mod+,"],
        aliases: ["preferences", "options", "theme", "time format", "calendars"],
        run: () => openSettings(),
      },
      {
        id: "settings.ai",
        title: "AI Settings…",
        group: "General",
        aliases: [
          "models",
          "api key",
          "openai",
          "chatgpt",
          "anthropic",
          "claude",
          "gemini",
          "grok",
        ],
        run: () => openSettings("ai"),
      },
      {
        id: "settings.connectedApps",
        title: "Connected Apps Settings…",
        group: "General",
        aliases: ["mcp", "claude", "chatgpt", "assistants", "connected apps"],
        run: () => openSettings("connectedApps"),
      },
      {
        id: "edit.undo",
        title: "Undo",
        group: "General",
        keys: ["mod+z"],
        run: () => void undoStep(history),
      },
      {
        id: "edit.redo",
        title: "Redo",
        group: "General",
        keys: ["mod+shift+z"],
        run: () => void redoStep(history),
      },
      {
        id: "account.signIn",
        title: "Sign In…",
        group: "General",
        when: "Signed out",
        aliases: ["account", "sync", "log in"],
        enabled: () => auth.status === "signedOut",
        run: () => toggleOverlay("signIn"),
      },
      {
        id: "account.signOut",
        title: "Sign Out",
        group: "General",
        when: "Signed in",
        aliases: ["account", "log out"],
        enabled: () => auth.status === "signedIn",
        run: () => {
          closeOverlay();
          void window.cal.auth.signOut();
        },
      },
    ];

    return [...views, ...navigate, ...todo, ...calendar, ...sets, ...general];
  }, [actions, history, auth.status, requestAccess, setAccount, setDevice, device.calendarSets]);
}
