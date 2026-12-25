import type { Interval } from "@cal/scheduler";
import type { CalendarView, CalMcpBackend } from "./types";

/**
 * The only way the server reads a calendar. Device calendars stay on the Mac, so whatever a
 * remote backend says, it knows at most when the user is busy, and never everything.
 */
export async function readCalendar(backend: CalMcpBackend, range: Interval): Promise<CalendarView> {
  const { coverage, events } = await backend.calendar(range);
  if (backend.origin === "local_mcp") return { coverage, events };
  const { missing } = coverage;
  // Without shared busy times there is nothing for an event to be.
  if (coverage.level === "cal_only")
    return { coverage: { level: "cal_only", missing }, events: [] };
  return {
    coverage: { level: "partial", missing },
    events: events
      .filter((event) => event.busy)
      .map(({ start, end }) => ({ start, end, busy: true })),
  };
}
