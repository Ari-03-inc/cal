import { type AccountSettings, type DeviceSettings, useSettings } from "@cal/app-core";
import { addDays, type DayKey, fromDayKey, toOffsetIso, weekday } from "@cal/domain";
import { useEffect, useRef } from "react";
import { useToday } from "./clock";
import { dockDateLabel, drawDockIcons } from "./dockIcon";
import { openEdit } from "./events";
import { eventRecording, meetingsActions } from "./meetings";
import { usesHour12 } from "./time";
import { showToast } from "./toast";
import { closeOverlay, jumpTo, openProposal, openRecordSetup, openSettings, select } from "./ui";

/*
 * The window's side of Cal outside its window (main/desk.ts): it reports the settings
 * the menu bar, notifications and Local MCP follow, shows what they ask for, and draws the Dock icon.
 */

// Reports the settings the menu bar, notifications and Local MCP follow.
export function useDeskPrefs(account: AccountSettings, device: DeviceSettings) {
  const { showDeclined } = account;
  const { hiddenCalendars, calendarSets, calendarSet, menuBar, callNotices, morningSummary } =
    device;
  const { freeCalendars, defaultCalendar } = device;
  const hour12 = usesHour12();
  useEffect(() => {
    void window.cal.setDesk({
      hiddenCalendars,
      calendarSets,
      calendarSet,
      showDeclined,
      freeCalendars,
      defaultCalendar,
      hour12,
      menuBar,
      callNotices,
      morningSummary,
    });
  }, [
    hiddenCalendars,
    calendarSets,
    calendarSet,
    showDeclined,
    freeCalendars,
    defaultCalendar,
    hour12,
    menuBar,
    callNotices,
    morningSummary,
  ]);
}

// Reviews the proposals whose links are opened. Until this has run, main keeps them.
export function useProposalLinks() {
  useEffect(() => window.cal.onProposal(openProposal), []);
}

// Shows the day (and opens the event) the menu bar or a notification was clicked for. The
// event is fetched here: a window just opened hasn't loaded any yet.
export function useReveal(gridToday: DayKey, showWeekends: boolean, zone: string) {
  const latest = useRef({ gridToday, showWeekends, zone });
  latest.current = { gridToday, showWeekends, zone };
  useEffect(
    () =>
      window.cal.onReveal((target) => {
        if ("settings" in target) {
          openSettings(target.settings);
          return;
        }
        if ("recording" in target) {
          closeOverlay();
          // Asked for by name, so it shows even if it was hidden.
          void meetingsActions.showPill();
          return;
        }
        const { day, eventId, record } = target;
        const { gridToday, showWeekends } = latest.current;
        const weekend = weekday(day) === 0 || weekday(day) === 6;
        closeOverlay();
        jumpTo(day, gridToday, !showWeekends && weekend);
        if (!eventId) return;
        void window.cal.calendar
          .events(toOffsetIso(fromDayKey(day)), toOffsetIso(fromDayKey(addDays(day, 1))))
          .catch(() => [])
          .then((events) => {
            const event = events.find((each) => each.id === eventId);
            if (!event) {
              if (record) showToast("That event is no longer on your calendar.");
              return;
            }
            select({ kind: "event", id: event.id });
            if (record) openRecordSetup(eventRecording(event));
            else openEdit(event, latest.current.zone);
          });
      }),
    [],
  );
}

/**
 * Draws the Dock icon (lib/dockIcon.ts) in both modes, for main to show the one that
 * suits the theme: with today's date while the setting is on, plain when it is off. Every
 * window has one, so the hidden Quick Entry panel turns the date over at midnight when no
 * other window is open.
 */
export function DockDate() {
  const { dockDate } = useSettings().device;
  const today = useToday();
  useEffect(() => {
    const icons = drawDockIcons(dockDate ? dockDateLabel(fromDayKey(today)) : undefined);
    if (icons) void window.cal.setDockIcon(icons);
  }, [dockDate, today]);
  return null;
}
