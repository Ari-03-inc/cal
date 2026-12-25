import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import {
  type AiCompletionResult,
  type AiPrivacyPrefs,
  type AiRunRequest,
  type AiState,
  quickEntryIntentJsonSchema,
} from "@cal/ai";
import {
  type AskAiEnv,
  accountDefaults,
  askAiPrompt,
  type Cal,
  createCal,
  deviceDefaults,
  ProposalStaleError,
  proposalFor,
  reviewProposal,
  type SerializedEntry,
  storeSource,
} from "@cal/app-core";
import type { ExternalEvent } from "@cal/calendar-source";
import type { Intent } from "@cal/intents";
import { LocalStore, type SqlDatabase, type SqlRow } from "@cal/sync";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { ReactElement } from "react";
import type { Root } from "react-dom/client";
import { applyFromWindow } from "../src/main/proposals";
import { bridgeSource } from "../src/renderer/src/lib/source";

/*
 * Ask AI in Quick Entry and the capture panel, in a happy-dom page over a real store. The
 * model is a stand-in whose answers the tests hand out.
 */

type Renderer = typeof import("./aiQuickEntryModules");
let ui: Renderer;
let root: Root;
let host: HTMLElement;
let store: LocalStore;
let cal: Cal;

const MODELS = ["Alpha", "Beta"].map((displayName, sortOrder) => ({
  connectionId: "a",
  modelId: displayName.toLowerCase(),
  provider: "openai" as const,
  authKind: "api_key" as const,
  displayName,
  sortOrder,
  capabilities: {
    streaming: true,
    structuredOutputs: true,
    effortLevels: ["low", "high"],
    verified: true,
  },
}));
const on: AiState = {
  enabled: true,
  connections: [
    {
      id: "a",
      provider: "openai",
      authKind: "api_key",
      label: "OpenAI",
      status: "ready",
      modelCount: 2,
      createdAt: 1,
    },
  ],
  models: MODELS,
  preferences: {
    enabled: true,
    defaults: { fast: { model: { connectionId: "a", modelId: "alpha" }, effort: "high" } },
    favorites: [],
    privacy: { includeEventTitles: false, includeEventNotes: false, shareAvailability: false },
  },
  refreshing: [],
  vaultAvailable: true,
  claudeAgentEnabled: false,
  chatGptOAuthEnabled: true,
};

let ai: AiState;
let runs: { request: AiRunRequest; answer: PromiseWithResolvers<AiCompletionResult> }[] = [];
let cancelled: string[] = [];
let hides = 0;
let settingsOpened = 0;
let access = "fullAccess";
let eventReads = 0;
let deviceEvents: ExternalEvent[] = [];
let readable: (start: string, end: string) => boolean = () => true;
let spans: [string, string][] = [];
let reset = () => {};
const none = () => () => undefined;
const bridge = {
  platform: "darwin",
  config: {},
  ai: {
    state: async () => ai,
    onChange: none,
    run: (request: AiRunRequest) => {
      const answer = Promise.withResolvers<AiCompletionResult>();
      runs.push({ request, answer });
      return answer.promise;
    },
    cancel: async (requestId: string) => void cancelled.push(requestId),
    openSettings: async () => void settingsOpened++,
  },
  calendar: {
    access: async () => access,
    calendars: async () => [],
    events: async (start: string, end: string) => {
      eventReads++;
      spans.push([start, end]);
      if (!readable(start, end)) throw new Error("No access");
      return deviceEvents.filter(
        (event) =>
          Date.parse(event.end) > Date.parse(start) && Date.parse(event.start) < Date.parse(end),
      );
    },
    onChange: none,
  },
  capture: {
    onReset: (listener: () => void) => {
      reset = listener;
      return () => undefined;
    },
    setSize: async () => undefined,
    hide: async () => void hides++,
  },
  setScale: () => undefined,
  onCommand: none,
};

const memoryStore = () => {
  const db = new Database(":memory:");
  const adapter: SqlDatabase = {
    run: (sql, params = []) => {
      db.query(sql).run(...params);
    },
    all: (sql, params = []) => db.query<SqlRow, SqlRow[keyof SqlRow][]>(sql).all(...params),
    transaction: (fn) => db.transaction(fn)(),
  };
  return new LocalStore(adapter);
};

beforeAll(async () => {
  GlobalRegistrator.register({ url: "http://localhost/" });
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  Object.assign(window, { cal: bridge });
  ui = await import("./aiQuickEntryModules");
});
afterAll(async () => {
  await GlobalRegistrator.unregister();
});
beforeEach(() => {
  ai = on;
  runs = [];
  cancelled = [];
  hides = 0;
  settingsOpened = 0;
  access = "fullAccess";
  eventReads = 0;
  deviceEvents = [];
  readable = () => true;
  spans = [];
  store = memoryStore();
  cal = createCal(storeSource(store));
  host = document.createElement("div");
  document.body.append(host);
  root = ui.createRoot(host);
});
afterEach(async () => {
  await ui.act(async () => root.unmount());
  document.body.replaceChildren();
});

const settle = () => ui.act(async () => void (await Bun.sleep(5)));
const show = async (element: ReactElement) => {
  await ui.act(async () =>
    root.render(ui.createElement(ui.CalProvider, { cal, children: element })),
  );
  await settle();
};
let closes = 0;
const quickEntry = () => {
  closes = 0;
  return show(
    ui.createElement(ui.QuickEntryForm, {
      env: {
        projects: [],
        calendars: [],
        account: accountDefaults,
        device: deviceDefaults,
        zone: "America/Los_Angeles",
        refreshEvents: async () => undefined,
      },
      frame: ({ children, onKeyDown }) => ui.createElement("div", { onKeyDown }, children),
      onClose: () => closes++,
      onSubmit: (save) => void save(),
    }),
  );
};
const field = () => {
  const input = host.querySelector("input");
  if (!input) throw new Error("No text field");
  return input;
};
const button = (name: string) => {
  const found = [...host.querySelectorAll("button")].find(
    (each) =>
      each.getAttribute("aria-label")?.startsWith(name) || each.textContent?.startsWith(name),
  );
  if (!found) throw new Error(`No button "${name}" in ${host.textContent}`);
  return found;
};
const click = async (name: string) => {
  await ui.act(async () => button(name).click());
  await settle();
};
const type = (text: string) =>
  ui.act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field(), text);
    field().dispatchEvent(new Event("input", { bubbles: true }));
  });
const press = async (key: string, init: KeyboardEventInit = {}) => {
  await ui.act(
    async () =>
      void (document.activeElement ?? field()).dispatchEvent(
        new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }),
      ),
  );
  await settle();
};
const titles = () => store.list("tasks").map(({ title }) => title);

const task = (over: object = {}) => ({
  kind: "create_task",
  title: "Call Sam",
  naturalText: "",
  notes: null,
  when: "date",
  whenDate: "2027-03-02",
  deadline: null,
  estimateMin: null,
  priority: null,
  projectUuid: null,
  tags: null,
  reminderAt: null,
  recurrenceRule: null,
  ...over,
});
const answer = async (intents: object[], over: object = {}, index = runs.length - 1) => {
  await ui.act(async () =>
    runs[index]?.answer.resolve({
      text: "",
      json: { summary: "Adds a to-do.", intents, clarification: "", ...over },
      model: { connectionId: "a", modelId: "alpha" },
    }),
  );
  await settle();
};

describe("Quick Entry", () => {
  test("Enter adds the to-do on this Mac and asks no AI", async () => {
    await quickEntry();
    await type("Call Sam tomorrow");
    await press("Enter");
    expect(titles()).toEqual(["Call Sam"]);
    expect(runs).toEqual([]);
    expect(eventReads).toBe(0);
  });

  test("with AI off there is no sign of it, and ⌥Enter is only Enter", async () => {
    ai = { ...on, enabled: false };
    await quickEntry();
    await type("Call Sam");
    expect(host.textContent).not.toContain("Ask AI");
    await press("Enter", { altKey: true });
    expect(titles()).toEqual(["Call Sam"]);
    expect(runs).toEqual([]);
  });

  test("Ask AI shows what would change, Apply makes it, and one undo takes it back", async () => {
    await quickEntry();
    expect(button("Ask AI").disabled).toBe(true);
    await type("ask sam and alex about march");
    await click("Ask AI");
    expect(runs).toHaveLength(1);
    expect(runs[0]?.request).toMatchObject({
      role: "fast",
      schema: quickEntryIntentJsonSchema(),
      prompt: expect.stringContaining("ask sam and alex about march"),
    });
    // Nothing of the calendar is even read when none of it may be shared.
    expect(eventReads).toBe(0);
    await press("Enter");
    expect(titles()).toEqual([]);
    await answer([task(), task({ title: "Call Alex", priority: 1 })]);
    expect(titles()).toEqual([]);
    expect(host.textContent).toContain("Adds a to-do.");
    expect([...host.querySelectorAll("[data-change]")].map((each) => each.textContent)).toEqual([
      'Add to-do "Call Sam"Date 2027-03-02',
      'Add to-do "Call Alex"Date 2027-03-02 · Priority 1',
    ]);
    // Still held down from before: not an answer to what just appeared.
    await press("Enter", { repeat: true });
    expect(titles()).toEqual([]);
    await press("Enter");
    expect(titles().sort()).toEqual(["Call Alex", "Call Sam"]);
    expect(closes).toBe(1);
    expect(runs).toHaveLength(1);
    await cal.history.undo();
    expect(titles()).toEqual([]);
  });

  test("Enter again while it closes doesn't apply the changes twice", async () => {
    await quickEntry();
    await type("call sam");
    await click("Ask AI");
    await answer([task()]);
    // The host here never takes the entry away, as while it fades out.
    await press("Enter");
    await press("Enter");
    expect(titles()).toEqual(["Call Sam"]);
    expect(closes).toBe(1);
    expect(host.querySelector("[role=alert]")).toBeNull();
  });

  test("Escape stops the question, then leaves the answer, then closes", async () => {
    await quickEntry();
    await type("call sam");
    await press("Enter", { altKey: true });
    await press("Escape");
    expect(cancelled).toEqual([runs[0]?.request.requestId ?? ""]);
    await answer([task()]);
    expect(host.querySelectorAll("[data-change]")).toHaveLength(0);

    await press("Enter", { altKey: true });
    await answer([task()]);
    expect(host.querySelectorAll("[data-change]")).toHaveLength(1);
    await press("Escape");
    expect(host.querySelectorAll("[data-change]")).toHaveLength(0);
    expect(field().value).toBe("call sam");
    expect([titles(), closes]).toEqual([[], 0]);
    await press("Escape");
    expect(closes).toBe(1);
  });

  test("a model and effort chosen here are for this request only", async () => {
    await quickEntry();
    await type("call sam");
    await click("Model for this request");
    await ui.act(async () => document.querySelector<HTMLElement>("[title=beta]")?.click());
    await click("Ask AI");
    expect(runs[0]?.request).toMatchObject({ model: { connectionId: "a", modelId: "beta" } });
  });

  const savedModel = (modelId: string, over: Partial<AiState> = {}): AiState => ({
    ...on,
    preferences: {
      ...on.preferences,
      defaults: { fast: { model: { connectionId: "a", modelId }, effort: "high" } },
    },
    ...over,
  });
  const shownModel = () => button("Model for this request").getAttribute("aria-label");

  test("a saved model gone from its list: names the one that runs, with its effort", async () => {
    ai = savedModel("retired-1");
    await quickEntry();
    expect(shownModel()).toBe("Model for this request: Alpha, API key");
    // The saved effort was for the model that is gone.
    expect(button("Effort for this request").getAttribute("aria-label")).toBe(
      "Effort for this request: Auto",
    );
    // This request's own choice still comes first.
    await click("Model for this request");
    await ui.act(async () => document.querySelector<HTMLElement>("[title=beta]")?.click());
    expect(shownModel()).toBe("Model for this request: Beta, API key");
  });

  test("with nothing to run in its place, the saved model stays named", async () => {
    ai = savedModel("retired-1", { models: [] });
    await quickEntry();
    expect(shownModel()).toContain("Retired 1");
  });

  test("a saved model whose account is gone never becomes another account's", async () => {
    ai = savedModel("alpha", {
      connections: on.connections.map((each) => ({ ...each, id: "b" })),
      models: MODELS.map((each) => ({ ...each, connectionId: "b" })),
    });
    await quickEntry();
    expect(shownModel()).not.toContain("API key");
    expect(() => button("Effort for this request")).toThrow();
  });

  test("a question is shown, and there is nothing to apply", async () => {
    await quickEntry();
    await type("move it");
    await click("Ask AI");
    await answer([], { summary: "", clarification: "Move what?" });
    expect(host.textContent).toContain("Move what?");
    expect(button("Apply").disabled).toBe(true);
    await press("Enter");
    expect(closes).toBe(0);
  });

  test("changes that come with a question wait for its answer", async () => {
    await quickEntry();
    await type("call sam");
    await click("Ask AI");
    await answer([task()], { clarification: "Which Sam?" });
    expect(host.textContent).toContain("Which Sam?");
    expect(host.querySelectorAll("[data-change]")).toHaveLength(1);
    expect(button("Apply").disabled).toBe(true);
    await press("Enter");
    expect([titles(), closes]).toEqual([[], 0]);
    expect(cal.history.nextUndo).toBeUndefined();
    // Answered in the text, it can go on.
    await type("call sam lee");
    await click("Ask AI");
    await answer([task()]);
    await press("Enter");
    expect(titles()).toEqual(["Call Sam"]);
  });

  test.each([
    { kind: "resume_habits", today: "2027-03-02", habitUuid: null },
    { kind: "schedule_plan", scope: "today" },
    { kind: "delete_task", taskUuid: "t" },
  ])("refuses an answer with $kind in it", async (intent) => {
    store.insert("tasks", { uuid: "t", title: "Keep", position: 0, when: "anytime" });
    await quickEntry();
    await type("call sam");
    await click("Ask AI");
    await answer([task(), intent]);
    expect(host.querySelector("[role=alert]")).not.toBeNull();
    expect(host.querySelectorAll("[data-change]")).toHaveLength(0);
    await press("Enter");
    expect(titles()).toContain("Keep");
    expect(titles()).not.toContain("Call Sam");
  });

  test("trying again uses the model chosen by now", async () => {
    await quickEntry();
    await type("call sam");
    await click("Ask AI");
    const fail = async (index: number) => {
      await ui.act(async () =>
        runs[index]?.answer.reject({ code: "network", message: "Couldn't reach the provider." }),
      );
      await settle();
    };
    await fail(0);
    expect(runs[0]?.request.model).toBeUndefined();
    await click("Model for this request");
    await ui.act(async () => document.querySelector<HTMLElement>("[title=beta]")?.click());
    await click("Try again");
    expect(runs[1]?.request).toMatchObject({
      model: { connectionId: "a", modelId: "beta" },
      prompt: expect.stringContaining("call sam"),
    });
    await fail(1);
    await click("Model for this request");
    await ui.act(async () => document.querySelector<HTMLElement>("[title=alpha]")?.click());
    await click("Try again");
    expect(runs[2]?.request.model).toEqual({ connectionId: "a", modelId: "alpha" });
  });

  test("says when a time was chosen without seeing the calendars", async () => {
    access = "denied";
    await quickEntry();
    await type("call sam at 3");
    await click("Ask AI");
    await answer([task({ naturalText: "Call Sam tomorrow 3pm" })]);
    expect(host.textContent).toContain("Some calendar events weren't visible");
    await press("Enter");
    expect(titles()).toEqual(["Call Sam"]);
    expect(store.list("time_blocks")).toHaveLength(1);
  });

  test("a failure stays in place and can be tried again", async () => {
    await quickEntry();
    await type("call sam");
    await click("Ask AI");
    await ui.act(async () =>
      runs[0]?.answer.reject({ code: "quota_exceeded", message: "Limit reached." }),
    );
    await settle();
    expect(host.querySelector("[role=alert]")?.textContent).toBe("Limit reached.");
    await click("Try again");
    expect(runs).toHaveLength(2);
    await answer([task({ whenDate: "2027-02-31" })]);
    expect(host.querySelector("[role=alert]")?.textContent).toContain("couldn't be used");
    expect(titles()).toEqual([]);
  });

  test("changes based on something edited since are worked out again, without asking", async () => {
    const habit = await cal.source.insert("habits", {
      title: "Read",
      kind: "check",
      schedule: "fixed",
      display: "list",
      position: 0,
    });
    const log = { kind: "log_habit", habitUuid: habit, date: "2027-03-02", value: 1 };
    await quickEntry();
    await type("read on march 2");
    await click("Ask AI");
    await answer([log]);
    await cal.actions.logHabit(habit, "2027-03-02", 1);
    await press("Enter");
    expect(host.querySelector("[role=alert]")?.textContent).toContain("edited meanwhile");
    await click("Try again");
    expect(runs).toHaveLength(1);
    expect(host.querySelector("[role=alert]")).toBeNull();
  });
});

describe("the capture panel", () => {
  test("hiding it cancels the request and ignores what still comes", async () => {
    await show(ui.createElement(ui.CapturePanel));
    await type("call sam");
    await press("Enter", { altKey: true });
    expect(runs).toHaveLength(1);
    await ui.act(async () => reset());
    await settle();
    expect(cancelled).toEqual([runs[0]?.request.requestId ?? ""]);
    expect(field().value).toBe("");
    await type("something else");
    await answer([task()]);
    expect(host.querySelectorAll("[data-change]")).toHaveLength(0);
    expect(field().value).toBe("something else");
    await press("Enter");
    expect(titles()).toEqual(["something else"]);
    expect(runs).toHaveLength(1);
  });

  test("applying hides it", async () => {
    await show(ui.createElement(ui.CapturePanel));
    await type("call sam");
    await click("Ask AI");
    await answer([task()]);
    await click("Apply");
    expect(titles()).toEqual(["Call Sam"]);
    expect(hides).toBe(1);
  });

  test("opens its lists inside itself, and settings in the main window", async () => {
    await show(ui.createElement(ui.CapturePanel));
    await click("Model for this request");
    expect(host.querySelector("[data-picker=contained]")).not.toBeNull();
    await click("Manage connections");
    expect(settingsOpened).toBe(1);
  });
});

// What a window gets over the bridge: copies, from a main process that owns the store.
function openWindow(records: SerializedEntry[] = [], fromCapture = false) {
  const data = storeSource(store);
  return createCal(
    bridgeSource({
      data,
      applyProposal: async (...sent) => {
        const [proposal, options] = structuredClone(sent);
        const record = (entry: SerializedEntry) => records.push(structuredClone(entry));
        return structuredClone(applyFromWindow(store, proposal, options, { fromCapture, record }));
      },
    }),
  );
}
const NOW = new Date("2026-12-21T10:00:00-08:00");
const envOf = ({ source, actions }: Cal, over: Partial<AskAiEnv> = {}): AskAiEnv => ({
  source,
  actions,
  calendar: bridge.calendar as unknown as AskAiEnv["calendar"],
  account: accountDefaults,
  device: deviceDefaults,
  zone: "America/Los_Angeles",
  now: () => NOW,
  newId: () => crypto.randomUUID(),
  ai: { run: () => Promise.reject(new Error("Not used")), cancel: () => undefined },
  ...over,
});
const addHabit = () =>
  store.insert("habits", {
    title: "Read",
    kind: "check",
    schedule: "fixed",
    display: "list",
    position: 0,
  });

describe("applying from more than one window", () => {
  test("two windows can't both check off the same day", async () => {
    const habitUuid = addHabit();
    const [first, second] = [openWindow(), openWindow()];
    const log: Intent = { kind: "log_habit", habitUuid, date: "2026-12-21", value: 1 };
    const [mine, theirs] = await Promise.all([
      proposalFor([log], envOf(first)),
      proposalFor([log], envOf(second)),
    ]);
    const [one, two] = await Promise.allSettled([
      first.actions.applyProposal(mine),
      second.actions.applyProposal(theirs),
    ]);
    expect(one?.status).toBe("fulfilled");
    expect(two?.status === "rejected" && two.reason).toBeInstanceOf(ProposalStaleError);
    expect(two?.status === "rejected" && two.reason.records).toEqual([
      { table: "habit_entries", uuid: store.list("habit_entries")[0]?.uuid ?? "" },
    ]);
    expect(store.list("habit_entries")).toHaveLength(1);
    // Only the window that did it can undo it, in one step.
    expect(second.history.nextUndo).toBeUndefined();
    await first.history.undo();
    expect(store.list("habit_entries")).toEqual([]);
  });

  test("what the capture panel applies, the main window undoes", async () => {
    const records: SerializedEntry[] = [];
    const main = openWindow(records);
    cal = openWindow(records, true);
    await show(ui.createElement(ui.CapturePanel));
    await type("call sam");
    await click("Ask AI");
    await answer([task(), task({ title: "Call Alex" })]);
    await click("Apply");
    expect(hides).toBe(1);
    expect(titles().sort()).toEqual(["Call Alex", "Call Sam"]);

    expect(records).toHaveLength(1);
    for (const entry of records) main.history.record(entry);
    await main.history.settled();
    expect(main.history.nextUndo).toBe("Apply Proposal");
    await main.history.undo();
    expect(titles()).toEqual([]);
    await main.history.redo();
    expect(titles().sort()).toEqual(["Call Alex", "Call Sam"]);
  });

  test("the main window keeps its own step, and a refusal records none", async () => {
    const records: SerializedEntry[] = [];
    const main = openWindow(records);
    const add: Intent = { kind: "create_task", title: "Once" };
    const proposal = await proposalFor([add], envOf(main));
    await main.actions.applyProposal(proposal);
    expect(main.history.nextUndo).toBeDefined();
    const panel = openWindow(records, true);
    await expect(panel.actions.applyProposal(proposal)).rejects.toThrow("already applied");
    expect(records).toEqual([]);
  });
});

describe("what Ask AI sends of the calendar", () => {
  const event = (title: string, day: string, over: Partial<ExternalEvent> = {}): ExternalEvent => ({
    id: title,
    calendarId: "work",
    title,
    notes: `${title} notes`,
    start: `2026-12-${day}T09:00:00-08:00`,
    end: `2026-12-${day}T10:00:00-08:00`,
    allDay: false,
    recurring: false,
    busy: true,
    ...over,
  });
  const BUSY = "2026-12-22T09:00:00-08:00";
  beforeEach(() => {
    deviceEvents = [
      event("Standup", "22"),
      event("Focus", "23", { busy: false }),
      event("Holiday", "24", { allDay: true }),
      event("Team lunch", "25", { calendarId: "fyi" }),
      event("Secret", "26", { calendarId: "hidden" }),
      event("Skipped", "27", { myStatus: "declined" }),
    ];
  });
  const device = { ...deviceDefaults, freeCalendars: ["fyi"], hiddenCalendars: ["hidden"] };
  const context = async (text: string, privacy: Partial<AiPrivacyPrefs>) => {
    const { prompt } = await askAiPrompt(
      text,
      { ...on.preferences.privacy, ...privacy },
      envOf(cal, { device }),
    );
    return JSON.parse(prompt.split("\n")[1] ?? "");
  };

  test("nothing, for a request that isn't about time", async () => {
    expect(await context("Buy milk", { shareAvailability: true })).not.toHaveProperty("busy");
    // The calendar isn't even read.
    expect(eventReads).toBe(0);
  });

  test("whatever is switched on, only times that count as busy", async () => {
    for (const includeEventTitles of [false, true])
      for (const includeEventNotes of [false, true])
        for (const shareAvailability of [false, true])
          for (const text of ["Buy milk", "Find time to read after my standup"]) {
            const sent = await context(text, {
              includeEventTitles,
              includeEventNotes,
              shareAvailability,
            });
            const times = shareAvailability && text !== "Buy milk";
            expect(sent.busy).toEqual(
              times ? [{ start: BUSY, end: "2026-12-22T10:00:00-08:00" }] : undefined,
            );
            const told = includeEventTitles || includeEventNotes;
            expect(sent.events?.length).toBe(told ? 4 : undefined);
            for (const each of sent.events ?? []) {
              expect("title" in each).toBe(includeEventTitles);
              expect("notes" in each).toBe(includeEventNotes);
            }
            const written = JSON.stringify(sent);
            for (const day of ["23", "24", "25", "26", "27"])
              expect(written).not.toContain(`2026-12-${day}T`);
            expect(written.includes(BUSY)).toBe(times);
            for (const hidden of ["Secret", "Skipped"]) expect(written).not.toContain(hidden);
          }
  });
});

describe("a block outside the week the calendar was read for", () => {
  const far: Intent = { kind: "create_task", naturalText: "Call Sam jan 20 3pm ~30m" };

  test("has its own day looked at", async () => {
    const proposal = await proposalFor([far], envOf(cal));
    const block = proposal.changes.find(({ table }) => table === "time_blocks");
    expect(block).toMatchObject({ kind: "insert" });
    const at = (time: string) => Date.parse(`2027-01-20T${time}:00-08:00`);
    expect(spans.map(([start, end]) => [Date.parse(start), Date.parse(end)])).toEqual([
      [NOW.getTime(), Date.parse("2026-12-29T00:00:00-08:00")],
      [at("15:00"), at("15:30")],
    ]);
    expect(proposal.coverage.level).toBe("full");
    expect(proposal.requiresLocalFinalization).toBe(false);
  });

  test("is only partly checked when that day can't be read", async () => {
    readable = (start) => start < "2027";
    const proposal = await proposalFor([far], envOf(cal));
    expect(proposal.coverage.level).toBe("cal_only");
    expect(proposal.requiresLocalFinalization).toBe(true);
    expect(reviewProposal(proposal).warnings.join()).toContain("weren't visible");
  });

  test("counts when one is only moved, and a near one needs no second look", async () => {
    const task_uuid = store.insert("tasks", { title: "Spec", position: 0, when: "anytime" });
    const uuid = store.insert("time_blocks", {
      task_uuid,
      start_at: "2026-12-22T09:00:00-08:00",
      end_at: "2026-12-22T10:00:00-08:00",
      time_zone: "America/Los_Angeles",
      source: "manual",
    });
    const move = (start: string): Intent => ({ kind: "move_block", blockUuid: uuid, start });
    await proposalFor([move("2026-12-23T09:00:00-08:00")], envOf(cal));
    expect(spans).toHaveLength(1);
    await proposalFor([move("2027-02-01T09:00:00-08:00")], envOf(cal));
    expect(spans).toHaveLength(3);
  });
});

describe("the review", () => {
  const details = async (...intents: Intent[]) => {
    const names = [...store.list("projects"), ...store.list("areas")];
    return reviewProposal(await proposalFor(intents, envOf(cal)), names).changes.map(
      (change) => change.details,
    );
  };

  test("shows what is saved exactly as it is", async () => {
    const notes = `Take THE Train To Tahoe\n${"T and more ".repeat(60)}END`;
    const rule = "FREQ=WEEKLY;BYDAY=TU,TH;UNTIL=20261231T235959Z";
    const project = store.insert("projects", { title: "Trip To Tahoe", position: 0 });
    const [shown = ""] = await details({
      kind: "create_task",
      title: "Pack",
      notes,
      whenDate: "2026-12-29",
      deadline: "2026-12-31",
      estimateMin: 45,
      priority: 2,
      projectUuid: project,
      tags: ["Travel", "Tent"],
      reminderAt: "2026-12-29T08:00:00-08:00",
      recurrenceRule: rule,
      recurrenceMode: "after_completion",
    });
    for (const part of [
      `Notes ${notes}`,
      `Repeats ${rule}`,
      "Repeats from when it was done",
      "Tags Travel,Tent",
      "Date 2026-12-29",
      "Deadline 2026-12-31",
      "Estimate 45m",
      "Priority 2",
      "Project Trip To Tahoe",
      "Reminder 2026-12-29 08:00:00-08:00",
    ])
      expect(shown).toContain(part);
  });

  test("shows a block's times, the area, and every When", async () => {
    const area = store.insert("areas", { title: "Home", position: 0 });
    const shown = await details({
      kind: "create_task",
      naturalText: "Call Sam tomorrow 3pm ~30m",
      areaUuid: area,
    });
    expect(shown.join("\n")).toContain("Starts 2026-12-22 15:00:00-08:00");
    expect(shown.join("\n")).toContain("Ends 2026-12-22 15:30:00-08:00");
    expect(shown.join("\n")).toContain("Area Home");
    for (const [when, said] of [
      ["inbox", "Inbox"],
      ["anytime", "Anytime"],
      ["someday", "Someday"],
    ] as const)
      expect(await details({ kind: "create_task", title: "x", when })).toEqual([said]);
  });

  test("shows it all on screen", async () => {
    await quickEntry();
    await type("pack");
    await click("Ask AI");
    const notes = `Take THE Train. ${"T".repeat(400)}END`;
    await answer([task({ notes, recurrenceRule: "FREQ=DAILY;UNTIL=20271231T235959Z" })]);
    const shown = host.querySelector("[data-change]")?.textContent;
    expect(shown).toContain(notes);
    expect(shown).toContain("UNTIL=20271231T235959Z");
  });
});
