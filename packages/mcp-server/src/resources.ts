import { toZonedDayKey } from "@cal/domain";
import type { McpScope } from "@cal/intents";
import { readCalendar } from "./calendar";
import type { Session } from "./dispatch";
import { previewScopes, viewOf } from "./proposals";
import type { JsonObject } from "./protocol";
import { SCHEDULE_PREVIEW_URI, schedulePreviewHtml, UI_MIME_TYPE } from "./schedulePreview";
import { habitsView, rangeOf, scheduleView, TASK_LISTS, tasksView } from "./views";

const JSON_TYPE = "application/json";
const MAX_TASKS = 200;

export const RESOURCES: readonly JsonObject[] = [
  {
    uri: "cal://today",
    name: "today",
    title: "Today",
    description: "Today's schedule, to-dos and habits",
    mimeType: JSON_TYPE,
  },
  {
    uri: "cal://habits/summary",
    name: "habits",
    title: "Habits",
    description: "Active habits with streak, strength and today's status",
    mimeType: JSON_TYPE,
  },
  {
    uri: SCHEDULE_PREVIEW_URI,
    name: "schedule-preview",
    title: "Schedule preview",
    description: "Shows a proposal's changes for review",
    mimeType: UI_MIME_TYPE,
  },
];

export const RESOURCE_TEMPLATES: readonly JsonObject[] = [
  {
    uriTemplate: "cal://tasks/{list}",
    name: "tasks",
    title: "To-dos in a list",
    description: `One of ${TASK_LISTS.join(", ")}`,
    mimeType: JSON_TYPE,
  },
  {
    uriTemplate: "cal://proposals/{proposalId}",
    name: "proposal",
    title: "Proposal",
    description: "A proposal's changes and whether it was applied",
    mimeType: JSON_TYPE,
  },
];

export interface ResourceReader {
  scopes: readonly McpScope[];
  // The same for everyone, so any cache may keep it.
  isStatic?: boolean;
  // Undefined when there is no such record.
  read(session: Session): Promise<JsonObject | undefined>;
}

const json = (value: object) => ({ mimeType: JSON_TYPE, text: JSON.stringify(value) });

const today: ResourceReader = {
  scopes: ["schedule:read", "tasks:read", "habits:read"],
  async read({ backend, now, can }) {
    const settings = await backend.settings();
    const { timeZone } = settings;
    const day = toZonedDayKey(now.getTime(), timeZone);
    const range = rangeOf(day, day, timeZone);
    const [snapshot, calendar] = await Promise.all([
      backend.snapshot(),
      readCalendar(backend, range),
    ]);
    return json({
      date: day,
      timeZone,
      schedule: scheduleView(snapshot, calendar, settings, range, timeZone, can),
      tasks: tasksView(snapshot, { list: "today", limit: MAX_TASKS }, day),
      habits: habitsView(snapshot, settings, now.getTime()),
    });
  },
};

const habits: ResourceReader = {
  scopes: ["habits:read"],
  async read({ backend, now }) {
    const [settings, snapshot] = await Promise.all([backend.settings(), backend.snapshot()]);
    return json(habitsView(snapshot, settings, now.getTime()));
  },
};

const preview: ResourceReader = {
  scopes: [],
  isStatic: true,
  read: async () => ({
    mimeType: UI_MIME_TYPE,
    text: schedulePreviewHtml(),
    // No outside origins at all: everything it needs is in the page.
    _meta: { ui: { csp: {}, prefersBorder: true } },
  }),
};

export function findResource(uri: string): ResourceReader | undefined {
  if (uri === "cal://today") return today;
  if (uri === "cal://habits/summary") return habits;
  if (uri === SCHEDULE_PREVIEW_URI) return preview;
  const list = TASK_LISTS.find((each) => uri === `cal://tasks/${each}`);
  if (list)
    return {
      scopes: ["tasks:read"],
      async read({ backend, now }) {
        const [settings, snapshot] = await Promise.all([backend.settings(), backend.snapshot()]);
        const day = toZonedDayKey(now.getTime(), settings.timeZone);
        return json(tasksView(snapshot, { list, limit: MAX_TASKS }, day));
      },
    };
  const proposalId = /^cal:\/\/proposals\/(prop_[A-Za-z0-9_-]{1,100})$/.exec(uri)?.[1];
  if (proposalId)
    return {
      scopes: ["proposals:create"],
      async read(session) {
        const stored = await session.backend.getProposal(proposalId);
        if (!stored) return undefined;
        // It shows what the preview did, so it takes the same scopes.
        session.need(["proposals:create", ...previewScopes(stored.proposal.intents)]);
        return json(viewOf(stored, session));
      },
    };
  return undefined;
}
