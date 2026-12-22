import { activeSet, hiddenWith } from "@cal/app-core";
import type { CalendarSource, DeviceCalendar, ExternalEvent } from "@cal/calendar-source";
import type { DeskPrefs } from "../../shared/api";

export interface VisibleCalendarsOptions {
  calendar: CalendarSource;
  // Which calendars show, as the window last said. Undefined until it has.
  desk: () => DeskPrefs | undefined;
  now: () => number;
}

/** What assistants may know of this Mac's calendars: only the ones showing count. */
export function visibleCalendars({ calendar, desk, now }: VisibleCalendarsOptions) {
  return {
    // The calendars the user has showing, or undefined when that can't be known.
    async shownCalendars(): Promise<DeviceCalendar[] | undefined> {
      if (!desk() || (await calendar.access()) !== "fullAccess") return undefined;
      const calendars = await calendar.calendars();
      // As they are by now.
      const chosen = desk();
      if (!chosen) return undefined;
      const set = activeSet(chosen.calendarSets, chosen.calendarSet, new Date(now()));
      const hidden = hiddenWith(set, calendars, chosen.hiddenCalendars);
      return calendars.filter(({ id }) => !hidden.includes(id));
    },

    // As Ask AI does it: an all-day event doesn't stand in the way of work.
    takesTime: (event: ExternalEvent) =>
      event.busy &&
      !event.allDay &&
      event.myStatus !== "declined" &&
      !desk()?.freeCalendars.includes(event.calendarId),
  };
}
